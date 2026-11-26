/**
 * Diagnostic: where does export encode time go? Encodes the same 1080p content with WebCodecs
 * from different frame sources and encoder modes. Not part of the stress suite.
 *   npx tsx stress/probe-encode.ts
 */
import { build, preview } from 'vite';
import { launch, launchPlan } from './browser';
import { ROOT } from './tools';

await build({ root: ROOT, logLevel: 'warn' });
const server = await preview({ root: ROOT, logLevel: 'warn', preview: { host: '127.0.0.1', port: 4182, strictPort: false } });
const browser = await launch(launchPlan({ headed: false, gpu: 'hardware' }));
const page = await (await browser.newContext()).newPage();
// tsx compiles named inner functions with an `__name` helper that does not exist in the page.
await page.addInitScript({ content: 'globalThis.__name = (f) => f;' });
await page.goto(`${server.resolvedUrls?.local[0]}?harness&gpu=low-power`);

const results = await page.evaluate(async () => {
  const W = 1920;
  const H = 1080;
  const N = 240;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'low-power' });
  if (!adapter) throw new Error('no adapter');
  const device = await adapter.requestDevice();
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('webgpu') as GPUCanvasContext;
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque', usage: 0x10 | 0x01 | 0x02 });
  // Gradient plus per-frame grain, like the test media (ffmpeg noise=alls=14): realistic entropy.
  const rgbaFrames: Uint8Array[] = [];
  const nv12Frames: Uint8Array[] = [];
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return (seed >>> 16) & 255;
  };
  for (let i = 0; i < 6; i++) {
    const rgba = new Uint8Array(W * H * 4);
    const nv12 = new Uint8Array((W * H * 3) / 2);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const g = (rand() % 29) - 14;
        const o = (y * W + x) * 4;
        rgba[o] = Math.max(0, Math.min(255, ((x + i * 8) & 255) + g));
        rgba[o + 1] = Math.max(0, Math.min(255, ((y + i * 4) & 255) + g));
        rgba[o + 2] = Math.max(0, Math.min(255, ((x ^ y) & 255) + g));
        rgba[o + 3] = 255;
        nv12[y * W + x] = Math.max(0, Math.min(255, ((x + y + i * 6) & 255) + g));
      }
    }
    for (let k = W * H; k < nv12.length; k++) nv12[k] = 128 + (rand() % 9) - 4;
    rgbaFrames.push(rgba);
    nv12Frames.push(nv12);
  }
  const tex = device.createTexture({ size: [W, H], format, usage: 0x02 | 0x01 | 0x04 });

  async function run(label: string, mode: 'quality' | 'realtime', source: 'canvas' | 'rgba' | 'nv12', hardwareAcceleration: HardwareAcceleration) {
    const config: VideoEncoderConfig = { codec: 'avc1.640028', width: W, height: H, bitrate: 16e6, framerate: 30, bitrateMode: 'variable', latencyMode: mode, avc: { format: 'avc' }, hardwareAcceleration };
    const support = await VideoEncoder.isConfigSupported(config);
    if (!support.supported) return { label, supported: false };
    let bytes = 0;
    let outputs = 0;
    let err: string | null = null;
    const enc = new VideoEncoder({ output: (c) => { bytes += c.byteLength; outputs++; }, error: (e) => { err = String(e); } });
    enc.configure(config);
    let createMs = 0;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const tc = performance.now();
      let vf: VideoFrame;
      const ts = Math.round((i * 1e6) / 30);
      const rgba = rgbaFrames[i % rgbaFrames.length];
      const nv12 = nv12Frames[i % nv12Frames.length];
      if (source === 'canvas') {
        device.queue.writeTexture({ texture: tex }, rgba, { bytesPerRow: W * 4 }, [W, H]);
        const enc2 = device.createCommandEncoder();
        enc2.copyTextureToTexture({ texture: tex }, { texture: ctx.getCurrentTexture() }, [W, H]);
        device.queue.submit([enc2.finish()]);
        const bmp = canvas.transferToImageBitmap();
        vf = new VideoFrame(bmp, { timestamp: ts, duration: 33333 });
        bmp.close();
      } else if (source === 'rgba') {
        vf = new VideoFrame(rgba, { format: 'RGBA', codedWidth: W, codedHeight: H, timestamp: ts, duration: 33333 });
      } else {
        vf = new VideoFrame(nv12, { format: 'NV12', codedWidth: W, codedHeight: H, timestamp: ts, duration: 33333 });
      }
      createMs += performance.now() - tc;
      while (enc.encodeQueueSize > 8) await new Promise((r) => enc.addEventListener('dequeue', r, { once: true }));
      enc.encode(vf, { keyFrame: i % 60 === 0 });
      vf.close();
    }
    await enc.flush();
    const ms = performance.now() - t0;
    enc.close();
    return { label, supported: true, fps: Math.round((N / ms) * 1000), mbps: Math.round(((bytes * 8) / (N / 30) / 1e6) * 10) / 10, createMsPerFrame: Math.round((createMs / N) * 100) / 100, outputs, err };
  }

  const out = [];
  device.pushErrorScope('validation');
  for (const [label, mode, source, hw] of [
    ['canvas bitmap, quality, HW', 'quality', 'canvas', 'prefer-hardware'],
    ['canvas bitmap, realtime, HW', 'realtime', 'canvas', 'prefer-hardware'],
    ['RGBA bytes, quality, HW', 'quality', 'rgba', 'prefer-hardware'],
    ['NV12 bytes, quality, HW', 'quality', 'nv12', 'prefer-hardware'],
    ['NV12 bytes, realtime, HW', 'realtime', 'nv12', 'prefer-hardware'],
    ['NV12 bytes, quality, SW', 'quality', 'nv12', 'prefer-software'],
  ] as const) {
    out.push(await run(label, mode, source, hw));
  }
  const gpuError = await device.popErrorScope();
  out.push({ label: 'webgpu validation', error: gpuError ? gpuError.message : null });
  return out;
});
for (const r of results) console.log(JSON.stringify(r));
await browser.close();
await server.close();
