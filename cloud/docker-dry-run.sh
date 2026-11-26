#!/usr/bin/env bash
# Dry-run the cloud notebook in a clean Ubuntu container without a GPU. It runs the same steps and
# the same stress command as the notebook, so the Linux GPU flags and the SwiftShader fallback are
# exercised. Catches Linux-only breakage before spending a cloud GPU session.
#
#   docker build -t cardboard-nle-dry -f cloud/dry-run.Dockerfile cloud
#   docker run --rm --shm-size=2g -v "$PWD/cloud:/nb" -v "$PWD/stress/docker-results:/out" \
#     -v cardboard-nle-npm:/root/.npm cardboard-nle-dry bash /nb/docker-dry-run.sh [all | scenario,list] [extra stress args]
# Add --cpus=2 to the docker command to approximate a free Colab VM.
set -euo pipefail
ONLY="${1:-all}"
EXTRA="${2:-}"
export DEBIAN_FRONTEND=noninteractive
command -v python3 > /dev/null || { apt-get -o Acquire::Retries=5 update -qq && apt-get -o Acquire::Retries=5 install -y -qq python3 > /dev/null; }

# Same unpacking as the notebook's second code cell.
python3 - << 'EOF'
import base64, io, json, os, tarfile
nb = json.load(open('/nb/cardboard-nle-stress.ipynb'))
cell = next(c for c in nb['cells'] if c['cell_type'] == 'code' and 'PAYLOAD = "' in ''.join(c['source']))
payload = ''.join(cell['source']).split('PAYLOAD = "')[1].split('"')[0]
os.makedirs('/work/cardboard-nle', exist_ok=True)
tarfile.open(fileobj=io.BytesIO(base64.b64decode(payload)), mode='r:gz').extractall('/work/cardboard-nle', filter='data')
print('unpacked', len(payload), 'base64 bytes')
EOF

cd /work/cardboard-nle
T0=$(date +%s)
ALLOW_NO_GPU=1 bash cloud/setup-linux-gpu.sh
for i in 1 2 3 4; do
  npm ci --no-audit --no-fund --loglevel=error --fetch-retries=5 --prefer-offline && break
  echo "npm ci failed (attempt $i), retrying"
  sleep $((i * 5))
done
T1=$(date +%s)
SELECT=""
if [ "$ONLY" != "all" ]; then SELECT="--only $ONLY"; fi
# Chrome's own stderr (GPU process errors etc.) goes to chrome-stderr.log.
DEBUG=pw:browser npx tsx stress/run.ts --quick --timeout-min 45 $SELECT $EXTRA 2> chrome-stderr.log || echo "stress run exited with $?"
T2=$(date +%s)
echo "timing: setup $((T1 - T0)) s, stress run $((T2 - T1)) s"
mkdir -p /out
cp -r stress/results/* /out/ 2> /dev/null || true
cp chrome-stderr.log /out/ 2> /dev/null || true
grep -E "\[err\]" chrome-stderr.log | grep -vE "scaling_|dbus|Fontconfig|UPower|bus\.cc|OpenH264" | head -20 || true
