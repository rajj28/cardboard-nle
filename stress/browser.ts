import fs from 'node:fs';
import { chromium, type Browser, type LaunchOptions } from 'playwright';

export type GpuMode = 'hardware' | 'swiftshader';

export interface LaunchPlan {
  description: string;
  options: LaunchOptions;
}

const COMMON = [
  '--enable-unsafe-webgpu',
  '--ignore-gpu-blocklist',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
];

const LINUX_CHROME = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome'];

/**
 * Branded Chrome is required: Chromium builds without proprietary codecs cannot decode H.264.
 *
 * Linux + NVIDIA (Colab/Kaggle T4, cloud VMs): headless Chrome needs Vulkan without a surface and
 * Dawn's adapter blocklist disabled, otherwise requestAdapter() returns null on server drivers.
 * Hardware video decode is not available there (Chrome's VA-API path does not support NVIDIA),
 * so WebCodecs decodes on the CPU while compositing runs on the GPU.
 */
export function launchPlan(o: { headed: boolean; channel?: string; gpu: GpuMode; executablePath?: string }): LaunchPlan {
  const args = [...COMMON];
  if (o.gpu === 'swiftshader') args.push('--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader');

  if (process.platform === 'linux') {
    const exe = o.executablePath ?? LINUX_CHROME.find((p) => fs.existsSync(p));
    if (!exe) throw new Error('Google Chrome not found; run cloud/setup-linux-gpu.sh or pass --chrome <path>');
    if (o.gpu === 'hardware') {
      args.push(
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--disable-vulkan-surface',
        '--disable-gpu-sandbox',
        '--enable-dawn-features=allow_unsafe_apis,disable_adapter_blocklist',
        '--disable-dawn-features=disallow_unsafe_apis',
      );
    }
    args.push('--no-sandbox', '--disable-dev-shm-usage');
    return {
      description: `Chrome at ${exe} (headless, Linux, ${o.gpu === 'hardware' ? 'Vulkan GPU' : 'SwiftShader'})`,
      options: { executablePath: exe, headless: !o.headed, args },
    };
  }

  if (o.executablePath) {
    return { description: `Chrome at ${o.executablePath}`, options: { executablePath: o.executablePath, headless: !o.headed, args } };
  }
  const channel = o.channel ?? 'chrome';
  return {
    description: `${channel} channel (${o.headed ? 'headed' : 'headless'}, ${o.gpu === 'hardware' ? 'default GPU' : 'SwiftShader'})`,
    options: { channel, headless: !o.headed, args },
  };
}

export async function launch(plan: LaunchPlan): Promise<Browser> {
  return chromium.launch(plan.options);
}
