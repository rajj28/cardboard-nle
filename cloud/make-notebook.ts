/**
 * Build cloud/cardboard-nle-stress.ipynb: a self-contained notebook for a free cloud GPU
 * (Google Colab T4 or Kaggle T4). The project source is embedded as a base64 tarball, so the
 * notebook is the only file to upload.   npm run cloud:notebook
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../stress/tools';

const INCLUDE = ['package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'index.html', 'README.md', 'src', 'stress', 'cloud'];
const EXCLUDE = ['stress/.store', 'stress/results', 'stress/docker-results', 'cloud/*.ipynb', '*.log'];
/** Measured with cloud/docker-dry-run.sh limited to 2 CPUs (free Colab), without a GPU. */
const QUICK_ESTIMATE =
  'A rehearsal limited to 2 CPUs and no GPU took 36 minutes plus setup, most of it CPU video decode and rendering the test media; expect less on a T4, where compositing moves off the CPU.';

const tarball = path.join(os.tmpdir(), `cardboard-nle-${process.pid}.tgz`);
execFileSync('tar', ['-czf', tarball, ...EXCLUDE.flatMap((e) => ['--exclude', e]), '-C', ROOT, ...INCLUDE.filter((p) => fs.existsSync(path.join(ROOT, p)))]);
const payload = fs.readFileSync(tarball).toString('base64');
fs.rmSync(tarball);

const md = (text: string) => ({ cell_type: 'markdown', metadata: {}, source: text.trim().split('\n').map((l, i, a) => (i < a.length - 1 ? `${l}\n` : l)) });
const code = (text: string) => ({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: text.trim().split('\n').map((l, i, a) => (i < a.length - 1 ? `${l}\n` : l)) });

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    accelerator: 'GPU',
    colab: { gpuType: 'T4', provenance: [] },
    kernelspec: { name: 'python3', display_name: 'Python 3' },
    language_info: { name: 'python' },
  },
  cells: [
    md(`
# Cardboard NLE engine: end-to-end stress test on a free cloud GPU

Runs the browser NLE prototype (WebCodecs decode, WebGPU compositing, parallel export) in headless Google Chrome on an NVIDIA GPU and writes the stress report.

- **Google Colab:** Runtime > Change runtime type > **T4 GPU**, then Runtime > **Run all**.
- **Kaggle:** Settings > Accelerator > **GPU T4 x2** (or P100), Settings > Internet **on** (needs a phone-verified account), then **Run all**.

The project is embedded in this notebook. The setup cell installs Chrome, a Vulkan loader, ffmpeg and Node.js 22.

How to read the numbers:
- Chrome on Linux does not use NVIDIA hardware video decoding (its VA-API path is disabled on NVIDIA), so WebCodecs decodes on the VM's CPU: 2 vCPUs on free Colab, 4 on Kaggle. Compositing, scaling and readback run on the GPU. Expect decode-bound results (many tracks, 4K, long-GOP seeks) to miss their targets; correctness checks must still pass.
- If Chrome cannot get a hardware WebGPU adapter, the harness falls back to SwiftShader and says so in the report header.
`),
    code(`
!nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv
!nproc && free -g | head -2
`),
    code(`
import base64, io, os, tarfile
WORK = '/content' if os.path.isdir('/content') else ('/kaggle/working' if os.path.isdir('/kaggle/working') else os.getcwd())
PROJECT = os.path.join(WORK, 'cardboard-nle')
os.makedirs(PROJECT, exist_ok=True)
PAYLOAD = "${payload}"
archive = tarfile.open(fileobj=io.BytesIO(base64.b64decode(PAYLOAD)), mode='r:gz')
try:
    archive.extractall(PROJECT, filter='data')
except TypeError:  # Python without extraction filters
    archive.extractall(PROJECT)
print('project unpacked to', PROJECT)
`),
    code(`!bash {PROJECT}/cloud/setup-linux-gpu.sh`),
    code(`!cd {PROJECT} && for i in 1 2 3 4; do npm ci --no-audit --no-fund --loglevel=error --fetch-retries=5 && break; echo "npm ci failed (attempt $i), retrying"; sleep $((i * 5)); done`),
    md(`
Quick mode runs every scenario with shorter durations. ${QUICK_ESTIMATE} Set \`FULL_RUN = True\` for the full-length suite (roughly twice as long).
`),
    code(`
FULL_RUN = False
ARGS = ('' if FULL_RUN else '--quick') + ' --timeout-min 45'
!cd {PROJECT} && npx tsx stress/run.ts {ARGS}
`),
    code(`
import glob
from IPython.display import Markdown, display
reports = sorted(glob.glob(f'{PROJECT}/stress/results/*/report.md'))
if reports:
    REPORT = reports[-1]
    display(Markdown(open(REPORT).read()))
else:
    REPORT = None
    print('No report was written: see the output of the previous cell.')
`),
    code(`
import shutil
if REPORT:
    archive = shutil.make_archive(os.path.join(WORK, 'cardboard-nle-stress-results'), 'zip', os.path.dirname(REPORT))
    print(archive)
    try:
        from google.colab import files
        files.download(archive)
    except Exception:
        print('Download the zip from the file browser (Kaggle: the Output tab).')
`),
  ],
};

const out = path.join(ROOT, 'cloud', 'cardboard-nle-stress.ipynb');
fs.writeFileSync(out, JSON.stringify(notebook, null, 1));
console.log(`${out}: ${(fs.statSync(out).size / 1024).toFixed(0)} KB (embedded project ${(payload.length / 1024).toFixed(0)} KB base64)`);
