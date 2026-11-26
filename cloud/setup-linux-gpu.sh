#!/usr/bin/env bash
# Prepare a Linux + NVIDIA machine (Google Colab / Kaggle T4, any cloud GPU VM) for the stress
# test: Google Chrome (H.264 support), Vulkan for headless WebGPU, ffmpeg, Node.js 22.
#
# Headless WebGPU on server NVIDIA drivers needs three things that are not there by default:
#   1. an NVIDIA Vulkan ICD matching the running driver,
#   2. a Vulkan loader new enough for the driver (drivers >= 570 declare Vulkan 1.4),
#   3. Chrome flags that skip the swapchain and Dawn's adapter blocklist (set in stress/browser.ts).
set -euo pipefail

SUDO=""
SUDO_E=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; SUDO_E="sudo -E"; fi
export DEBIAN_FRONTEND=noninteractive
APT="$SUDO apt-get -o Acquire::Retries=5 -y -qq"

# Downloads with retries: transient TLS / connection resets are common on shared cloud VMs.
fetch() { # fetch <url> <output file>
  local i
  for i in 1 2 3 4 5; do
    if curl -fsSL --connect-timeout 20 --retry 3 --retry-delay 2 -o "$2" "$1"; then return 0; fi
    echo "download failed: $1 (attempt $i)" >&2
    sleep $((i * 3))
  done
  return 1
}

echo "== GPU"
DRIVER_MAJOR=0
if nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader 2> /dev/null; then
  DRIVER_MAJOR="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1 | cut -d. -f1)"
elif [ "${ALLOW_NO_GPU:-0}" = "1" ]; then
  echo "no NVIDIA GPU: continuing without one (ALLOW_NO_GPU=1, the stress test falls back to SwiftShader)"
else
  echo "No NVIDIA GPU visible. Colab: Runtime > Change runtime type > T4 GPU. Kaggle: Settings > Accelerator > GPU." >&2
  exit 1
fi

echo "== system packages"
NEED=()
for p in wget curl gnupg ca-certificates ffmpeg dbus vulkan-tools procps; do
  dpkg -s "$p" > /dev/null 2>&1 || NEED+=("$p")
done
if [ "${#NEED[@]}" -gt 0 ]; then
  $APT update
  $APT install "${NEED[@]}" > /dev/null
else
  echo "already installed"
fi

if [ "${DRIVER_MAJOR}" -gt 0 ]; then
  # The image may ship the Vulkan ICD of an older driver; it has to match the running one.
  if ! dpkg -s "libnvidia-gl-${DRIVER_MAJOR}" > /dev/null 2>&1 && ! dpkg -s "libnvidia-gl-${DRIVER_MAJOR}-server" > /dev/null 2>&1; then
    echo "installing libnvidia-gl-${DRIVER_MAJOR} (Vulkan ICD for the running driver)"
    $APT install "libnvidia-gl-${DRIVER_MAJOR}" > /dev/null \
      || $APT install "libnvidia-gl-${DRIVER_MAJOR}-server" > /dev/null \
      || echo "warning: libnvidia-gl-${DRIVER_MAJOR} not installable (driver libraries may be host-mounted); using the Vulkan ICD that is present"
  fi
fi

if [ "${DRIVER_MAJOR}" -ge 570 ] && ! vulkaninfo --summary 2> /dev/null | grep -q "apiVersion *= *1\.4"; then
  . /etc/os-release
  echo "driver ${DRIVER_MAJOR} needs a Vulkan 1.4 loader: adding the LunarG repository for ${VERSION_CODENAME}"
  if fetch https://packages.lunarg.com/lunarg-signing-key-pub.asc /tmp/lunarg.asc \
    && fetch "https://packages.lunarg.com/vulkan/lunarg-vulkan-${VERSION_CODENAME}.list" /tmp/lunarg.list; then
    $SUDO apt-key add /tmp/lunarg.asc > /dev/null 2>&1 || true
    $SUDO cp /tmp/lunarg.list "/etc/apt/sources.list.d/lunarg-vulkan-${VERSION_CODENAME}.list"
    $APT update || true
    $APT install libvulkan1 > /dev/null || echo "warning: could not upgrade the Vulkan loader"
  else
    echo "warning: LunarG repository unreachable; keeping the distribution Vulkan loader"
  fi
fi

echo "== Vulkan"
vulkaninfo --summary 2> /dev/null | grep -E "apiVersion|deviceName|driverName" | head -6 || echo "warning: vulkaninfo failed (WebGPU may fall back to SwiftShader)"

echo "== Google Chrome"
if ! command -v google-chrome-stable > /dev/null; then
  fetch https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb /tmp/google-chrome.deb
  $APT install /tmp/google-chrome.deb > /dev/null
fi
google-chrome-stable --version

echo "== Node.js"
NODE_MAJOR="$(node -v 2> /dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
if [ -z "${NODE_MAJOR}" ] || [ "${NODE_MAJOR}" -lt 22 ]; then
  fetch https://deb.nodesource.com/setup_22.x /tmp/nodesource_setup.sh
  ${SUDO_E} bash /tmp/nodesource_setup.sh > /dev/null
  $APT install nodejs > /dev/null
fi
node -v
ffmpeg -version | head -1

# Chrome logs errors without a system bus.
$SUDO mkdir -p /run/dbus
$SUDO dbus-daemon --system --fork 2> /dev/null || $SUDO /etc/init.d/dbus start 2> /dev/null || true

echo "setup complete"
