import { Asset } from './asset';
import { displaySizes, drawList, layersAt, storeSize, windowJobs } from './compose';
import type { ExportInitMsg, ExportSegmentMsg, ExportWorkerMsg, Fault, PlainDecoderConfig } from './export-protocol';
import { FrameCache, acquireAll } from './frame-cache';
import { FrameProvider } from './frame-provider';
import { GpuRenderer } from './gpu';
import type { Timeline } from './timeline';
import { errorInfo, withTimeout } from './util';
import { webgpuContext } from './webgpu-flags';

/**
 * Renders and encodes one contiguous range of timeline frames ("segment").
 * Several of these run in parallel; the coordinator stitches their packets into one MP4.
 */
/** Throughput matters more than latency here: decode further ahead with deeper decoder queues. */
const LOOKAHEAD = 16;
const CUT_LOOKAHEAD = 45;
const DECODE_QUEUE_DEPTH = 12;

interface State {
  worker: number;
  renderer: GpuRenderer;
  cache: FrameCache;
  provider: FrameProvider;
  assets: Map<string, Asset>;
  timeline: Timeline;
  /** Both null in readback mode: no canvas is ever created. */
  canvas: OffscreenCanvas | null;
  ctx: GPUCanvasContext | null;
  /** Owned render target for the readback path. */
  output: GPUTexture;
  /**
   * 'bitmap': canvas.transferToImageBitmap() -> VideoFrame, stays on the GPU.
   * 'readback': copy to CPU and build the VideoFrame from bytes. Used when the browser cannot wrap
   * a WebGPU canvas snapshot in a VideoFrame (e.g. SwiftShader).
   */
  snapshot: 'bitmap' | 'readback';
}

let state: State | null = null;
let busy = false;
let current: { segment: number; attempt: number } | null = null;

const post = (msg: ExportWorkerMsg, transfer: Transferable[] = []) => self.postMessage(msg, { transfer });

// Uncaught errors do not reliably reach the parent's Worker.onerror (module workers, async
// callbacks), so report them explicitly. A worker that dies silently is caught by the watchdog.
function reportCrash(message: string): void {
  post({ type: 'error', segment: current?.segment ?? null, attempt: current?.attempt ?? null, error: { name: 'WorkerCrash', message: `worker crashed: ${message}` } });
}
self.addEventListener('error', (ev) => reportCrash(ev.message || String(ev.error)));
self.addEventListener('unhandledrejection', (ev) => reportCrash(errorInfo(ev.reason).message));

async function init(msg: ExportInitMsg): Promise<void> {
  const t0 = performance.now();
  let renderer = await GpuRenderer.create(msg.powerPreference);
  let canvas: OffscreenCanvas | null = null;
  let ctx: GPUCanvasContext | null = null;
  let snapshot = msg.snapshot;
  if (snapshot === 'bitmap') {
    // Probe the zero-copy path once: WebGPU canvas -> ImageBitmap -> VideoFrame. Where the browser
    // cannot do it (or loses the device trying), export through CPU readback on a fresh device.
    try {
      canvas = new OffscreenCanvas(msg.width, msg.height);
      ctx = webgpuContext(canvas);
      renderer.configureCanvas(ctx);
      renderer.composite([], ctx.getCurrentTexture());
      const bitmap = canvas.transferToImageBitmap();
      new VideoFrame(bitmap, { timestamp: 0 }).close();
      bitmap.close();
      await withTimeout(renderer.idle(), 5_000, 'canvas snapshot');
      await new Promise((r) => setTimeout(r, 300));
      if (renderer.isLost) throw new Error('device lost after the canvas snapshot');
    } catch (e) {
      console.warn(`[export] WebGPU canvas snapshot unavailable (${errorInfo(e).message}); using CPU readback`);
      snapshot = 'readback';
      // The failed attempt can take the device down a little later: never reuse it.
      renderer.onLost = null;
      renderer.destroy();
      renderer = await GpuRenderer.create(msg.powerPreference);
      canvas = null;
      ctx = null;
    }
  }
  // A lost device cannot be recovered mid-segment here: fail the segment so the coordinator
  // retries it on a fresh worker instead of waiting for the watchdog.
  renderer.onLost = (info) => {
    post({ type: 'error', segment: current?.segment ?? null, attempt: current?.attempt ?? null, error: { name: 'GpuLost', message: `GPU device lost (${info.reason}): ${info.message}` } });
  };
  const assets = new Map<string, Asset>();
  for (const a of msg.assets) assets.set(a.id, await Asset.open(a.id, a.blob, { sourceId: a.sourceId }));
  const cache = new FrameCache(msg.cacheBudgetMB * 1024 * 1024);
  const sizes = displaySizes(msg.timeline, msg.width, msg.height);
  const provider = new FrameProvider(renderer, cache, (asset) => storeSize(sizes, asset, [msg.width, msg.height]));
  provider.decodeQueueDepth = DECODE_QUEUE_DEPTH;
  const output = renderer.createOutputTexture(msg.width, msg.height);
  state = { worker: msg.worker, renderer, cache, provider, assets, timeline: msg.timeline, canvas, ctx, output, snapshot };
  post({ type: 'ready', worker: msg.worker, initMs: Math.round(performance.now() - t0), adapter: renderer.adapter.description || renderer.adapter.vendor, snapshot });
}
function plainConfig(c: VideoDecoderConfig): PlainDecoderConfig {
  let description: ArrayBuffer | undefined;
  const d = c.description;
  if (d) {
    const src = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
    description = src.slice().buffer;
  }
  return {
    codec: c.codec,
    codedWidth: c.codedWidth,
    codedHeight: c.codedHeight,
    description,
    colorSpace: c.colorSpace ? { ...c.colorSpace } : undefined,
  };
}

async function injectFault(f: Fault): Promise<never> {
  if (f.kind === 'crash') {
    // An uncaught exception surfaces as an `error` event on the Worker object in the coordinator.
    setTimeout(() => {
      throw new Error('injected crash (fault injection)');
    });
  }
  return new Promise<never>(() => {});
}

async function renderSegment(job: ExportSegmentMsg): Promise<void> {
  const s = state;
  if (!s) throw new Error('export worker not initialized');
  const { renderer, cache, provider, assets, timeline, canvas, ctx } = s;
  const before = provider.stats();
  const fps = timeline.fps;
  const frameDur = Math.round(1e6 / fps);
  const t0 = performance.now();
  let decodeWaitMs = 0;
  let encodeWaitMs = 0;
  let composeMs = 0;

  const chunks: { data: Uint8Array; ts: number; dur: number; key: boolean }[] = [];
  let bytes = 0;
  let encoded = 0;
  let decoderConfig: PlainDecoderConfig | null = null;
  let encodeError: unknown = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push({ data, ts: chunk.timestamp, dur: chunk.duration ?? frameDur, key: chunk.type === 'key' });
      bytes += data.byteLength;
      if (meta?.decoderConfig && !decoderConfig) decoderConfig = plainConfig(meta.decoderConfig);
      encoded++;
    },
    error: (e) => {
      encodeError = e;
      console.warn(`[export] encoder error in segment ${job.segment}: ${errorInfo(e).name}: ${errorInfo(e).message}`);
    },
  });
  encoder.configure(job.encoder);

  let lastProgress = 0;
  // Heartbeat while the loop is blocked on decode or encode: the watchdog must tell a slow segment
  // (software decode from a distant IDR on a small VM) from a hung one, and decoder output is the
  // signal that work is still happening.
  const progressMsg = (rendered: number) => ({
    type: 'progress' as const,
    segment: job.segment,
    attempt: job.attempt,
    rendered,
    encoded,
    decoded: provider.stats().totals.outputs - before.totals.outputs,
  });
  let renderedSoFar = 0;
  const heartbeat = setInterval(() => post(progressMsg(renderedSoFar)), 1000);
  try {
    for (let f = job.start; f < job.end; f++) {
      if (encodeError) throw encodeError;
      if (job.fault && f - job.start === job.fault.afterFrames) await injectFault(job.fault);

      const jobs = windowJobs(timeline, assets, f, LOOKAHEAD, false, CUT_LOOKAHEAD);
      provider.retainStreams(new Set(jobs.map((j) => j.stream)));
      for (const j of jobs) provider.prefetch(j.stream, j.asset, j.f0, j.f1 - j.f0);

      const layers = layersAt(timeline, assets, f, false);
      const td = performance.now();
      const entries = await acquireAll(cache, layers.map((l) => provider.request(l.stream, l.asset, l.frame, LOOKAHEAD)));
      decodeWaitMs += performance.now() - td;

      const tc = performance.now();
      const draws = drawList(layers, entries);
      const timestamp = Math.round((f * 1e6) / fps);
      let vf: VideoFrame | null = null;
      if (s.snapshot === 'bitmap' && canvas && ctx) {
        renderer.composite(draws, ctx.getCurrentTexture());
        try {
          const bitmap = canvas.transferToImageBitmap();
          vf = new VideoFrame(bitmap, { timestamp, duration: frameDur });
          bitmap.close();
        } catch (e) {
          s.snapshot = 'readback';
          console.warn(`[export] VideoFrame from WebGPU canvas failed (${errorInfo(e).message}); using CPU readback`);
        }
      }
      if (!vf) {
        renderer.composite(draws, s.output);
        const px = await renderer.readback(s.output);
        vf = new VideoFrame(px.data, {
          format: renderer.outputFormat === 'bgra8unorm' ? 'BGRA' : 'RGBA',
          codedWidth: px.width,
          codedHeight: px.height,
          timestamp,
          duration: frameDur,
          layout: [{ offset: 0, stride: px.stride }],
        });
      }
      for (const e of entries) {
        cache.release(e);
        cache.demote(e);
      }
      composeMs += performance.now() - tc;

      const te = performance.now();
      while (encoder.encodeQueueSize > 8 && !encodeError) await new Promise((r) => encoder.addEventListener('dequeue', r, { once: true }));
      encodeWaitMs += performance.now() - te;
      // The error callback closes the encoder; surface its error rather than "encode on a closed codec".
      if (encodeError) {
        vf.close();
        throw encodeError;
      }
      encoder.encode(vf, { keyFrame: (f - job.start) % job.gop === 0 });
      vf.close();

      const now = performance.now();
      renderedSoFar = f - job.start + 1;
      if (now - lastProgress > 100) {
        lastProgress = now;
        post(progressMsg(renderedSoFar));
      }
    }
    await encoder.flush();
    if (encodeError) throw encodeError;
  } finally {
    clearInterval(heartbeat);
    if (encoder.state !== 'closed') encoder.close();
  }
  if (!decoderConfig) throw new Error('encoder produced no decoder config');
  if (encoded !== job.end - job.start) throw new Error(`segment ${job.segment}: encoded ${encoded} of ${job.end - job.start} frames`);

  const data = new Uint8Array(bytes);
  const index = new Float64Array(chunks.length * 5);
  let offset = 0;
  chunks.forEach((c, i) => {
    data.set(c.data, offset);
    index.set([c.ts, c.dur, offset, c.data.byteLength, c.key ? 1 : 0], i * 5);
    offset += c.data.byteLength;
  });
  const ms = performance.now() - t0;
  const ps = provider.stats();
  const decoder = {
    fed: ps.totals.fed - before.totals.fed,
    outputs: ps.totals.outputs - before.totals.outputs,
    restarts: ps.totals.restarts - before.totals.restarts,
    stallExtends: ps.totals.stallExtends - before.totals.stallExtends,
    timeouts: ps.timeouts - before.timeouts,
    lanes: ps.lanes,
    ingestMs: ps.ingestMs - before.ingestMs,
  };
  post(
    {
      type: 'done',
      segment: job.segment,
      attempt: job.attempt,
      data: data.buffer,
      index,
      decoderConfig,
      stats: { ms: Math.round(ms), decodeWaitMs: Math.round(decodeWaitMs), composeMs: Math.round(composeMs), encodeWaitMs: Math.round(encodeWaitMs), frames: encoded, bytes, decoder },
    },
    [data.buffer, index.buffer],
  );
}

self.onmessage = async (ev: MessageEvent<ExportInitMsg | ExportSegmentMsg>) => {
  const msg = ev.data;
  if (msg.type === 'segment') current = { segment: msg.segment, attempt: msg.attempt };
  try {
    if (msg.type === 'init') await init(msg);
    else if (msg.type === 'segment') {
      if (busy) throw new Error('export worker is already rendering a segment');
      busy = true;
      try {
        await renderSegment(msg);
      } finally {
        busy = false;
      }
    }
  } catch (e) {
    const info = errorInfo(e);
    post({
      type: 'error',
      segment: msg.type === 'segment' ? msg.segment : null,
      attempt: msg.type === 'segment' ? msg.attempt : null,
      error: { name: info.name, message: info.message },
    });
  }
};
