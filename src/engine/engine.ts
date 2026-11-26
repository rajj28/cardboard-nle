import { Asset, type AssetInfo } from './asset';
import { barcodeGeometry, layerLuma, readBarcode, type BarcodeRead, type PixelBuffer } from './barcode';
import { probeCodecs, type CodecProbe } from './codecs';
import { displaySizes, drawList, layersAt, storeSize, windowJobs, type Layer } from './compose';
import type { LaneStats } from './decoder-lane';
import { FrameCache, acquireAll, type CachedFrame } from './frame-cache';
import { FrameProvider, type ProviderStats } from './frame-provider';
import { GpuRenderer, type AdapterSummary, type IngestPath, type PowerPreference } from './gpu';
import { buildProxy, type ProxyOptions, type ProxyReport } from './proxy';
import { validateTimeline, type Rect, type Timeline } from './timeline';
import { Deferred, GpuLostError, SupersededError, errorInfo, sleep, summarize, withTimeout, type Summary } from './util';
import { TextureUsage, webgpuContext } from './webgpu-flags';

export type { Layer } from './compose';

export interface EngineInit {
  cacheBudgetMB: number;
  powerPreference: PowerPreference;
}

export interface EnvInfo {
  adapter: AdapterSummary;
  outputFormat: string;
  outputSize: [number, number];
  /** False when frames are rendered offscreen only (the browser could not back a WebGPU canvas). */
  presentToCanvas: boolean;
  codecs: CodecProbe[];
  animationFrameInWorker: boolean;
  hardwareConcurrency: number;
  userAgent: string;
}
export interface AssetInput {
  id: string;
  blob: Blob;
  name?: string;
  sourceId?: number | null;
}

export interface EngineOptions {
  useProxies: boolean;
  /** Frames decoded ahead of the playhead during playback. */
  lookahead: number;
  /** Clips starting within this many frames get their decoder pre-rolled (cut-aware pre-roll). */
  cutLookahead: number;
  /** Frames decoded past a seek target (makes stepping forward instant). */
  seekLookahead: number;
  /** Frames to wait for before the playback clock starts. */
  prerollFrames: number;
  /**
   * When the frame due now is not decoded yet, the newest ready frame at most this many frames
   * older is shown instead (late). Keeps playback moving at a lower frame rate, with bounded
   * delay, when decoding cannot keep up; 0 shows only frames that are exactly on time.
   */
  maxLateFrames: number;
  /**
   * Tick source for playback.
   *  'frame' (default): a timer scheduled for the next frame's display time, polling every 4 ms
   *          only while a due frame is not decoded yet.
   *  'raf':  requestAnimationFrame in the worker. Chromium throttles it when the GPU process is
   *          saturated (measured: 250 ms gaps at 16 tracks), which turns decode headroom into drops.
   */
  clock: 'frame' | 'raf';
  cacheBudgetMB: number;
}

export interface Verification {
  ok: boolean;
  checked: number;
  skipped: number;
  mismatches: { stream: string; expectedFrame: number; expectedSource: number | null; got: BarcodeRead }[];
}

export interface RenderResult {
  frame: number;
  presented: boolean;
  /** Request until the composite finished on the GPU (GPUQueue.onSubmittedWorkDone): visible at the next refresh. */
  latencyMs: number;
  /** Request until the composite was submitted. The gap to latencyMs is queued GPU work, including
   *  hardware decodes still in flight (decoder output fires before the video engine is done). */
  submitMs: number;
  /** Request until every layer's frame was decoded and in the cache. */
  readyMs: number;
  cacheHit: boolean;
  layers: number;
  verification?: Verification;
}

export interface PlayOptions {
  from: number;
  to?: number;
  durationMs?: number;
  /** Read back and verify every Nth presented frame (0 = never). */
  verifyEvery?: number;
}

export interface PlaybackStats {
  from: number;
  to: number;
  expectedFrames: number;
  presented: number;
  dropped: number;
  droppedPct: number;
  /** Presented after their display slot (decoding was behind), at most maxLateFrames late. */
  late: number;
  /** Largest lateness observed, in frames. */
  maxLateFrames: number;
  dropsNearCuts: number;
  cutsInRange: number;
  maxConsecutiveDrops: number;
  notReadyTicks: number;
  ticks: number;
  tickMs: Summary;
  presentIntervalMs: Summary;
  prerollMs: number;
  durationMs: number;
  effectiveFps: number;
  targetFps: number;
  verified: number;
  verifyFailures: number;
  failureSamples: { frame: number; mismatches: Verification['mismatches'] }[];
  /** Share of wall time spent inside playback ticks (prefetch scheduling + composite). */
  tickWorkPct: number;
  /** Worker event-loop lag: how late a 4 ms interval timer fires. High = the worker thread is blocked. */
  loopLagMs: Summary;
  clock: 'frame' | 'raf';
  decode: DecodeDelta;
}

export interface DecodeDelta {
  fed: number;
  outputs: number;
  restarts: number;
  flushes: number;
  stallExtends: number;
  laneSteals: number;
  lanes: number;
  decodedFps: number;
  /** Share of wall time the engine worker spent in decode() calls / output handling / ticks. */
  feedPct: number;
  outputPct: number;
}

export interface SeekBench {
  count: number;
  latency: Summary;
  submit: Summary;
  readyLatency: Summary;
  cacheHits: number;
  verified: number;
  failures: number;
  failureSamples: { frame: number; mismatches: Verification['mismatches'] }[];
  decode: DecodeDelta;
  packetsPerSeek: number;
}

export interface ScrubBench {
  ticks: number;
  tickMs: number;
  issued: number;
  presented: number;
  updatesPerSec: number;
  superseded: number;
  stale: number;
  lagFrames: Summary;
  exactPct: number;
  latency: Summary;
  verified: number;
  failures: number;
  failureSamples: { frame: number; mismatches: Verification['mismatches'] }[];
  decode: DecodeDelta;
}

export interface EngineStats {
  presented: number;
  cache: { bytes: number; peakBytes: number; budgetBytes: number; entries: number; pinned: number; hits: number; misses: number; evictions: number };
  gpu: {
    textureBytes: number;
    pooledBytes: number;
    ingested: number;
    composited: number;
    ingestPath: IngestPath;
    ingestFallbackReason: string;
    validationErrors: number;
    lastValidationError: string;
    recoveries: number[];
  };
  provider: ProviderStats;
}

interface PlaybackHandle {
  stopped: boolean;
}

export type Emit = (event: string, data: unknown) => void;

const STEP_BACK_RETAIN = 30;

export class Engine {
  private renderer!: GpuRenderer;
  private provider!: FrameProvider;
  private ctx!: GPUCanvasContext;
  private output!: GPUTexture;
  readonly cache: FrameCache;
  private readonly assets = new Map<string, Asset>();
  private timeline: Timeline | null = null;
  private storeSizes = new Map<string, [number, number]>();
  private displayed: { frame: number; entries: CachedFrame[] } | null = null;
  private requestSeq = 0;
  private presentSeq = 0;
  private lastSeekFrame = -1;
  private playback: PlaybackHandle | null = null;
  private recovering: Deferred<void> | null = null;
  private readonly recoveries: number[] = [];
  private onRecovered: ((ms: number) => void) | null = null;
  private gcTimer: ReturnType<typeof setInterval> | null = null;
  private rafWorks = false;
  private disposed = false;
  /** False when the browser cannot back a WebGPU canvas here (seen with SwiftShader in containers). */
  private presentToCanvas = true;
  private probing = false;
  presented = 0;
  readonly opts: EngineOptions = { useProxies: false, lookahead: 8, cutLookahead: 20, seekLookahead: 2, prerollFrames: 4, maxLateFrames: 5, clock: 'frame', cacheBudgetMB: 512 };

  private constructor(
    private readonly canvas: OffscreenCanvas,
    private readonly powerPreference: PowerPreference,
    private readonly emit: Emit,
    cacheBudgetMB: number,
  ) {
    this.opts.cacheBudgetMB = cacheBudgetMB;
    this.cache = new FrameCache(cacheBudgetMB * 1024 * 1024);
  }

  static async create(canvas: OffscreenCanvas, init: EngineInit, emit: Emit): Promise<Engine> {
    const e = new Engine(canvas, init.powerPreference, emit, init.cacheBudgetMB);
    await e.initGpu();
    if (!(await e.probeCanvas())) {
      e.presentToCanvas = false;
      console.warn('[engine] presenting to the WebGPU canvas loses the device here; rendering offscreen only');
      await e.initGpu();
    }
    e.rafWorks = await probeAnimationFrame();
    e.gcTimer = setInterval(() => e.provider.gc(), 1000);
    return e;
  }

  /** Present one frame to the canvas and check that the device survives it. */
  private async probeCanvas(): Promise<boolean> {
    this.probing = true;
    try {
      const out = this.output;
      const target = this.ctx.getCurrentTexture();
      this.renderer.composite([], out, (enc) => enc.copyTextureToTexture({ texture: out }, { texture: target }, [out.width, out.height]));
      // A wedged GPU process never completes the work: count that as a failed probe too.
      await withTimeout(this.renderer.idle(), 5_000, 'first canvas present');
      await sleep(300);
      return !this.renderer.isLost;
    } catch (e) {
      console.warn(`[engine] canvas probe failed: ${errorInfo(e).message}`);
      return false;
    } finally {
      this.probing = false;
    }
  }

  private async initGpu(): Promise<void> {
    const renderer = await GpuRenderer.create(this.powerPreference);
    // Only the current device's loss matters; a replaced device (e.g. the one a failed canvas
    // probe took down) can report its loss late and must not trigger a second recovery.
    renderer.onLost = (info) => {
      if (renderer === this.renderer) void this.recover(info);
    };
    if (this.presentToCanvas) {
      const ctx = webgpuContext(this.canvas);
      renderer.configureCanvas(ctx, TextureUsage.COPY_DST);
      this.ctx = ctx;
    }
    this.renderer = renderer;
    this.output = renderer.createOutputTexture(this.canvas.width, this.canvas.height);
    if (this.provider) this.provider.renderer = renderer;
    else this.provider = new FrameProvider(renderer, this.cache, (a) => this.storeSizeFor(a));
  }

  async env(): Promise<EnvInfo> {
    return {
      adapter: this.renderer.adapter,
      outputFormat: this.renderer.outputFormat,
      outputSize: [this.canvas.width, this.canvas.height],
      presentToCanvas: this.presentToCanvas,
      codecs: await probeCodecs(),
      animationFrameInWorker: this.rafWorks,
      hardwareConcurrency: navigator.hardwareConcurrency,
      userAgent: navigator.userAgent,
    };
  }

  // ---------------------------------------------------------------- media & timeline

  async loadAssets(list: AssetInput[]): Promise<AssetInfo[]> {
    const opened = await Promise.all(list.map((a) => Asset.open(a.id, a.blob, { name: a.name, sourceId: a.sourceId ?? null })));
    for (const a of opened) {
      const old = this.assets.get(a.id);
      if (old) {
        this.cache.clear((e) => e.assetId === old.id || e.assetId === old.proxy?.id);
        old.dispose();
      }
      this.assets.set(a.id, a);
    }
    return opened.map((a) => a.info());
  }

  assetInfos(): AssetInfo[] {
    const out: AssetInfo[] = [];
    for (const a of this.assets.values()) {
      out.push(a.info());
      if (a.proxy) out.push(a.proxy.info());
    }
    return out;
  }

  setTimeline(t: Timeline): void {
    validateTimeline(t);
    for (const track of t.tracks) for (const c of track.clips) if (!this.assets.has(c.assetId)) throw new Error(`clip ${c.id}: unknown asset ${c.assetId}`);
    this.stop();
    // New clip set: release every decoder session (stream keys may be reused by different clips).
    this.provider.closeAll();
    this.timeline = t;
    const before = this.storeSizes;
    this.storeSizes = displaySizes(t, this.output.width, this.output.height);
    for (const [id, size] of before) {
      const now = this.storeSizes.get(id);
      if (!now || now[0] !== size[0] || now[1] !== size[1]) this.cache.clear((e) => e.assetId === id || e.assetId === `${id}~proxy`);
    }
  }

  setOptions(o: Partial<EngineOptions>): void {
    const proxiesChanged = o.useProxies !== undefined && o.useProxies !== this.opts.useProxies;
    Object.assign(this.opts, o);
    if (proxiesChanged) this.provider.closeAll();
    if (o.cacheBudgetMB !== undefined) this.cache.setBudget(o.cacheBudgetMB * 1024 * 1024);
  }

  private storeSizeFor(asset: Asset): [number, number] {
    return storeSize(this.storeSizes, asset, [this.output.width, this.output.height]);
  }

  private requireTimeline(): Timeline {
    if (!this.timeline) throw new Error('no timeline set');
    return this.timeline;
  }

  layersAt(frame: number): Layer[] {
    return layersAt(this.requireTimeline(), this.assets, frame, this.opts.useProxies);
  }

  // ---------------------------------------------------------------- rendering

  /** Composite into the owned output texture, mirror it to the canvas, and swap display pins. */
  private present(frame: number, entries: CachedFrame[], layers: Layer[], readback: boolean): Promise<PixelBuffer> | null {
    const out = this.output;
    if (this.presentToCanvas) {
      const target = this.ctx.getCurrentTexture();
      this.renderer.composite(drawList(layers, entries), out, (enc) =>
        enc.copyTextureToTexture({ texture: out }, { texture: target }, [out.width, out.height]),
      );
    } else {
      this.renderer.composite(drawList(layers, entries), out);
    }
    const pixels = readback ? this.renderer.readback(out) : null;
    const prev = this.displayed;
    this.displayed = { frame, entries };
    if (prev) for (const e of prev.entries) this.cache.release(e);
    this.presented++;
    return pixels;
  }

  /**
   * Decode (if needed) and present one timeline frame. This is the seek path.
   * Verification reads the output back after timing stops, unless `verifyInline` is set: concurrent
   * callers (scrubbing) need the readback in the same GPU submission as their composite.
   */
  async renderFrame(frame: number, opts: { verify?: boolean; verifyInline?: boolean; seq?: number } = {}): Promise<RenderResult> {
    const t = this.requireTimeline();
    if (frame < 0 || frame >= t.durationFrames) throw new RangeError(`frame ${frame} outside timeline`);
    const t0 = performance.now();
    const retainBehind = frame === this.lastSeekFrame - 1 ? STEP_BACK_RETAIN : 0;
    // Decode ahead only when moving forward frame by frame: speculative decodes after a random
    // seek would queue GPU work (frame ingest) in front of the next composite.
    const lookahead = frame === this.lastSeekFrame + 1 ? this.opts.seekLookahead : 0;
    this.lastSeekFrame = frame;
    for (let attempt = 0; ; attempt++) {
      if (this.recovering) await this.recovering.promise;
      const layers = this.layersAt(frame);
      this.provider.retainStreams(new Set(layers.map((l) => l.stream)));
      const cacheHit = layers.every((l) => this.cache.peek(l.asset.id, l.frame) !== undefined);
      let entries: CachedFrame[];
      try {
        entries = await acquireAll(
          this.cache,
          layers.map((l) => this.provider.request(l.stream, l.asset, l.frame, lookahead, retainBehind)),
        );
      } catch (e) {
        if (e instanceof GpuLostError && attempt < 3) continue;
        throw e;
      }
      const readyMs = performance.now() - t0;
      if (entries.some((e) => e.owner !== this.renderer)) {
        for (const e of entries) this.cache.release(e);
        if (attempt < 3) continue;
        throw new GpuLostError('frames belong to a lost GPU device');
      }
      if (opts.seq !== undefined) {
        if (opts.seq < this.presentSeq) {
          for (const e of entries) this.cache.release(e);
          return { frame, presented: false, latencyMs: readyMs, submitMs: readyMs, readyMs, cacheHit, layers: layers.length };
        }
        this.presentSeq = opts.seq;
      }
      const inline = !!opts.verify && !!opts.verifyInline;
      const pixels = this.present(frame, entries, layers, inline);
      const submitMs = performance.now() - t0;
      await this.renderer.idle();
      const latencyMs = performance.now() - t0;
      let px = pixels ? await pixels : null;
      if (opts.verify && !inline) px = await this.renderer.readback(this.output);
      const verification = px ? this.verify(px, layers) : undefined;
      return { frame, presented: true, latencyMs, submitMs, readyMs, cacheHit, layers: layers.length, verification };
    }
  }

  seek(frame: number, verify = false): Promise<RenderResult> {
    this.stop();
    return this.renderFrame(frame, { verify, seq: ++this.requestSeq });
  }

  /** Latest-wins: a newer target supersedes in-flight decodes that would need a different run. */
  async scrubTo(frame: number): Promise<RenderResult | null> {
    this.stop();
    try {
      return await this.renderFrame(frame, { seq: ++this.requestSeq });
    } catch (e) {
      if (e instanceof SupersededError) return null;
      throw e;
    }
  }

  private verify(px: PixelBuffer, layers: Layer[]): Verification {
    const mismatches: Verification['mismatches'] = [];
    let checked = 0;
    let skipped = 0;
    layers.forEach((l, i) => {
      const r = l.clip.rect;
      const { cell } = barcodeGeometry(l.original.width);
      const strip: Rect = [r[0], r[1], r[2], (r[3] * cell) / l.original.height];
      const occluded = layers.slice(i + 1).some((o) => overlaps(strip, o.clip.rect));
      if ((l.clip.rotation ?? 0) !== 0 || (l.clip.opacity ?? 1) < 1 || occluded || l.original.sourceId === null) {
        skipped++;
        return;
      }
      checked++;
      const got = readBarcode(layerLuma(px, r), l.original.width, l.original.height);
      if (!got.valid || got.frame !== (l.frame & 0xffff) || got.sourceId !== l.original.sourceId) {
        mismatches.push({ stream: l.stream, expectedFrame: l.frame, expectedSource: l.original.sourceId, got });
      }
    });
    return { ok: mismatches.length === 0, checked, skipped, mismatches };
  }

  // ---------------------------------------------------------------- playback

  /** Schedule the next playback tick: at `dueAt` (performance.now() time) or as soon as possible. */
  private schedule(cb: () => void, dueAt: number): void {
    if (this.opts.clock === 'raf' && this.rafWorks) requestAnimationFrame(() => cb());
    else setTimeout(cb, Math.max(0, dueAt - performance.now()));
  }

  /** Decode ahead for every clip intersecting [frame, frame + lookahead], and pre-roll upcoming cuts. */
  private prefetchWindow(frame: number): void {
    const jobs = windowJobs(this.requireTimeline(), this.assets, frame, this.opts.lookahead, this.opts.useProxies, this.opts.cutLookahead);
    this.provider.retainStreams(new Set(jobs.map((j) => j.stream)));
    for (const j of jobs) this.provider.prefetch(j.stream, j.asset, j.f0, j.f1 - j.f0);
  }

  private framesReady(from: number, count: number): boolean {
    const t = this.requireTimeline();
    for (let f = from; f < Math.min(t.durationFrames, from + count); f++) {
      for (const l of this.layersAt(f)) if (!this.cache.peek(l.asset.id, l.frame)) return false;
    }
    return true;
  }

  stop(): void {
    if (this.playback) this.playback.stopped = true;
  }

  /**
   * Real-time playback against the wall clock. The clock never waits for the decoder: a frame that
   * is not ready when its display slot passes is dropped (audio-style sync). Returns when playback
   * reaches `to` or stop() is called.
   */
  async play(o: PlayOptions): Promise<PlaybackStats> {
    this.stop();
    const t = this.requireTimeline();
    const fps = t.fps;
    const from = Math.min(Math.max(0, Math.floor(o.from)), t.durationFrames - 1);
    const to = Math.min(
      t.durationFrames,
      o.to ?? (o.durationMs !== undefined ? from + Math.ceil((o.durationMs * fps) / 1000) : t.durationFrames),
    );
    const verifyEvery = o.verifyEvery ?? 0;
    const before = this.decodeTotals();

    const tPre = performance.now();
    await this.renderFrame(from);
    this.prefetchWindow(from);
    const preroll = Math.max(0, Math.min(this.opts.prerollFrames, to - from - 1));
    const deadline = performance.now() + 3000;
    while (!this.framesReady(from + 1, preroll) && performance.now() < deadline) await sleep(2);
    const prerollMs = performance.now() - tPre;

    const cuts: number[] = [];
    for (const track of t.tracks) for (const c of track.clips) if (c.start > from && c.start < to) cuts.push(c.start);
    const nearCut = new Set<number>();
    for (const c of cuts) for (let d = -2; d <= 2; d++) nearCut.add(c + d);

    const handle: PlaybackHandle = { stopped: false };
    this.playback = handle;
    const done = new Deferred<void>();
    const verifications: Promise<void>[] = [];
    const tickGaps: number[] = [];
    const presentGaps: number[] = [];
    const failureSamples: PlaybackStats['failureSamples'] = [];
    let presented = 1;
    let dropped = 0;
    let dropsNearCuts = 0;
    let maxRun = 0;
    let notReadyTicks = 0;
    let ticks = 0;
    let verified = 0;
    let verifyFailures = 0;
    let displayed = from;
    let lastEmit = 0;
    let tickWorkMs = 0;
    let late = 0;
    let maxLate = 0;
    const maxLateFrames = Math.max(0, Math.floor(this.opts.maxLateFrames));
    const lags: number[] = [];
    let lastProbe = performance.now();
    const probe = setInterval(() => {
      const now = performance.now();
      lags.push(Math.max(0, now - lastProbe - 4));
      lastProbe = now;
    }, 4);
    const t0 = performance.now();
    let lastTick = t0;
    let lastPresent = t0;
    let end = to;

    const tick = () => {
      const now = performance.now();
      const target = from + Math.floor(((now - t0) * fps) / 1000);
      if (handle.stopped) {
        // Frames the clock passed but that never reached the screen count as dropped.
        const last = Math.min(to - 1, target);
        const missed = Math.max(0, last - displayed);
        dropped += missed;
        for (let f = displayed + 1; f <= last; f++) if (nearCut.has(f)) dropsNearCuts++;
        if (missed > maxRun) maxRun = missed;
        end = Math.max(displayed, last) + 1;
        done.resolve();
        return;
      }
      ticks++;
      tickGaps.push(now - lastTick);
      lastTick = now;
      if (target >= to) {
        const missed = Math.max(0, to - 1 - displayed);
        dropped += missed;
        for (let f = displayed + 1; f < to; f++) if (nearCut.has(f)) dropsNearCuts++;
        if (missed > maxRun) maxRun = missed;
        done.resolve();
        return;
      }
      // The playhead follows the clock even when frames are dropped.
      if (now - lastEmit > 66) {
        lastEmit = now;
        this.emit('frame', target);
      }
      try {
        this.prefetchWindow(target);
        if (target > displayed && !this.recovering) {
          // The frame due now, or else the newest ready frame at most maxLateFrames older.
          let shown = -1;
          let layers: Layer[] = [];
          let entries: CachedFrame[] = [];
          for (let f = target; f > displayed && f >= target - maxLateFrames; f--) {
            const ls = this.layersAt(f);
            const es = ls.map((l) => this.cache.peek(l.asset.id, l.frame));
            if (es.every((e) => e !== undefined && e.owner === this.renderer)) {
              shown = f;
              layers = ls;
              entries = es as CachedFrame[];
              break;
            }
          }
          if (shown >= 0) {
            const pinned = entries;
            for (const e of pinned) e.refs++;
            const previous = this.displayed?.entries ?? [];
            const px = this.present(shown, pinned, layers, verifyEvery > 0 && presented % verifyEvery === 0);
            // The playhead moved past the previous frame: let it go first under memory pressure.
            for (const e of previous) if (!pinned.includes(e)) this.cache.demote(e);
            if (px) {
              const verifiedFrame = shown;
              verifications.push(
                px.then(
                  (buf) => {
                    const v = this.verify(buf, layers);
                    verified++;
                    if (!v.ok) {
                      verifyFailures++;
                      if (failureSamples.length < 10) failureSamples.push({ frame: verifiedFrame, mismatches: v.mismatches });
                    }
                  },
                  () => {},
                ),
              );
            }
            const skipped = shown - displayed - 1;
            if (skipped > 0) {
              dropped += skipped;
              if (skipped > maxRun) maxRun = skipped;
              for (let f = displayed + 1; f < shown; f++) if (nearCut.has(f)) dropsNearCuts++;
            }
            if (shown < target) {
              late++;
              maxLate = Math.max(maxLate, target - shown);
            }
            presented++;
            presentGaps.push(now - lastPresent);
            lastPresent = now;
            displayed = shown;
          }
          if (shown !== target) notReadyTicks++;
        }
      } catch (e) {
        console.error('[engine] playback tick failed', errorInfo(e));
      }
      tickWorkMs += performance.now() - now;
      // Next tick: the display time of the frame after the one due now, or a 4 ms poll while the
      // due frame is still decoding.
      const nextDue = t0 + ((target + 1 - from) * 1000) / fps;
      this.schedule(tick, displayed >= target ? nextDue : now + 4);
    };
    this.schedule(tick, t0);
    await done.promise;
    clearInterval(probe);
    if (this.playback === handle) this.playback = null;
    await Promise.all(verifications);
    this.emit('frame', displayed);

    const durationMs = performance.now() - t0;
    const expected = Math.max(1, end - from);
    return {
      from,
      to: end,
      expectedFrames: expected,
      presented,
      dropped,
      droppedPct: Math.round((dropped / expected) * 10000) / 100,
      late,
      maxLateFrames: maxLate,
      dropsNearCuts,
      cutsInRange: cuts.length,
      maxConsecutiveDrops: maxRun,
      notReadyTicks,
      ticks,
      tickMs: summarize(tickGaps),
      presentIntervalMs: summarize(presentGaps),
      prerollMs: Math.round(prerollMs),
      durationMs: Math.round(durationMs),
      effectiveFps: Math.round((presented / (durationMs / 1000)) * 100) / 100,
      targetFps: fps,
      verified,
      verifyFailures,
      failureSamples,
      tickWorkPct: Math.round((tickWorkMs / Math.max(durationMs, 1)) * 1000) / 10,
      loopLagMs: summarize(lags),
      clock: this.opts.clock === 'raf' && this.rafWorks ? 'raf' : 'frame',
      decode: this.decodeDelta(before, durationMs),
    };
  }

  // ---------------------------------------------------------------- benchmarks

  private decodeTotals() {
    const s = this.provider.stats();
    return { ...s.totals, steals: s.laneSteals, lanes: s.lanes, t: performance.now() };
  }

  private decodeDelta(before: ReturnType<Engine['decodeTotals']>, ms?: number): DecodeDelta {
    const after = this.decodeTotals();
    const elapsed = ms ?? after.t - before.t;
    const outputs = after.outputs - before.outputs;
    const pctOf = (x: number) => Math.round((x / Math.max(elapsed, 1)) * 1000) / 10;
    return {
      fed: after.fed - before.fed,
      outputs,
      restarts: after.restarts - before.restarts,
      flushes: after.flushes - before.flushes,
      stallExtends: after.stallExtends - before.stallExtends,
      laneSteals: after.steals - before.steals,
      lanes: after.lanes,
      decodedFps: Math.round((outputs / Math.max(elapsed, 1)) * 1000 * 10) / 10,
      feedPct: pctOf(after.feedMs - before.feedMs),
      outputPct: pctOf(after.outputMs - before.outputMs),
    };
  }

  /** Sequential seeks. `cold` empties the frame cache before each seek (decoders stay warm). */
  async benchSeek(p: { frames: number[]; verify: boolean; cold: boolean }): Promise<SeekBench> {
    this.stop();
    const before = this.decodeTotals();
    const lat: number[] = [];
    const ready: number[] = [];
    const submit: number[] = [];
    const failureSamples: SeekBench['failureSamples'] = [];
    let hits = 0;
    let verified = 0;
    let failures = 0;
    for (const f of p.frames) {
      if (p.cold) this.cache.clear((e) => e.refs === 0);
      const r = await this.renderFrame(f, { verify: p.verify, seq: ++this.requestSeq });
      lat.push(r.latencyMs);
      ready.push(r.readyMs);
      submit.push(r.submitMs);
      if (r.cacheHit) hits++;
      if (r.verification) {
        verified++;
        if (!r.verification.ok) {
          failures++;
          if (failureSamples.length < 10) failureSamples.push({ frame: f, mismatches: r.verification.mismatches });
        }
      }
    }
    const decode = this.decodeDelta(before);
    return {
      count: p.frames.length,
      latency: summarize(lat),
      submit: summarize(submit),
      readyLatency: summarize(ready),
      cacheHits: hits,
      verified,
      failures,
      failureSamples,
      decode,
      packetsPerSeek: Math.round((decode.fed / Math.max(1, p.frames.length)) * 10) / 10,
    };
  }

  /** Simulated pointer drag: a new target every `tickMs`, without waiting for the previous one. */
  async benchScrub(p: { path: number[]; tickMs: number; verifyEvery: number }): Promise<ScrubBench> {
    this.stop();
    const before = this.decodeTotals();
    const lags: number[] = [];
    const latencies: number[] = [];
    const failureSamples: ScrubBench['failureSamples'] = [];
    const errors: unknown[] = [];
    const inflight = new Set<Promise<void>>();
    let issued = 0;
    let presented = 0;
    let superseded = 0;
    let stale = 0;
    let verified = 0;
    let failures = 0;
    let lastIssued = -1;
    let exact = 0;
    const t0 = performance.now();
    for (let i = 0; i < p.path.length; i++) {
      const target = p.path[i];
      if (target !== lastIssued) {
        lastIssued = target;
        issued++;
        const verify = p.verifyEvery > 0 && issued % p.verifyEvery === 0;
        const job = this.renderFrame(target, { seq: ++this.requestSeq, verify, verifyInline: true }).then(
          (r) => {
            if (!r.presented) {
              stale++;
              return;
            }
            presented++;
            latencies.push(r.latencyMs);
            if (r.verification) {
              verified++;
              if (!r.verification.ok) {
                failures++;
                if (failureSamples.length < 10) failureSamples.push({ frame: target, mismatches: r.verification.mismatches });
              }
            }
          },
          (e) => {
            if (e instanceof SupersededError) superseded++;
            else errors.push(e);
          },
        );
        inflight.add(job);
        void job.finally(() => inflight.delete(job));
      }
      const wait = t0 + (i + 1) * p.tickMs - performance.now();
      if (wait > 0) await sleep(wait);
      const shown = this.displayed?.frame ?? -1;
      const lag = shown < 0 ? p.path.length : Math.abs(target - shown);
      lags.push(lag);
      if (lag === 0) exact++;
    }
    await Promise.allSettled([...inflight]);
    if (errors.length) throw errors[0];
    const elapsed = performance.now() - t0;
    return {
      ticks: p.path.length,
      tickMs: p.tickMs,
      issued,
      presented,
      updatesPerSec: Math.round((presented / (elapsed / 1000)) * 10) / 10,
      superseded,
      stale,
      lagFrames: summarize(lags),
      exactPct: Math.round((exact / Math.max(1, p.path.length)) * 1000) / 10,
      latency: summarize(latencies),
      verified,
      failures,
      failureSamples,
      decode: this.decodeDelta(before, elapsed),
    };
  }

  async buildProxies(p: { assetIds: string[]; options: ProxyOptions; concurrency: number }): Promise<ProxyReport[]> {
    const queue = [...p.assetIds];
    const reports: ProxyReport[] = [];
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const asset = this.assets.get(id);
        if (!asset) throw new Error(`unknown asset ${id}`);
        const { proxy, report } = await buildProxy(asset, p.options);
        if (asset.proxy) {
          const old = asset.proxy;
          this.cache.clear((e) => e.assetId === old.id);
          old.dispose();
        }
        asset.proxy = proxy;
        reports.push(report);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, p.concurrency) }, worker));
    return reports.sort((a, b) => a.assetId.localeCompare(b.assetId));
  }

  // ---------------------------------------------------------------- resilience

  private async recover(info: GPUDeviceLostInfo): Promise<void> {
    if (this.disposed || this.recovering || this.probing) return;
    console.warn(`[engine] GPU device lost (${info.reason}): ${info.message}`);
    const t0 = performance.now();
    const path = this.renderer.ingestPath;
    const gate = new Deferred<void>();
    void gate.promise.catch(() => {});
    this.recovering = gate;
    this.cache.dropAll();
    this.displayed = null;
    this.provider.rejectAll(new GpuLostError(info.message || 'GPU device lost'));
    for (let attempt = 1; ; attempt++) {
      try {
        await this.initGpu();
        // Keep a learned ingest fallback across devices instead of failing a frame to re-learn it.
        this.renderer.ingestPath = path;
        break;
      } catch (e) {
        if (attempt >= 5) {
          this.recovering = null;
          gate.reject(e);
          this.emit('fatal', errorInfo(e));
          return;
        }
        await sleep(200 * attempt);
      }
    }
    const ms = performance.now() - t0;
    this.recoveries.push(Math.round(ms));
    this.recovering = null;
    gate.resolve();
    this.onRecovered?.(ms);
    this.emit('gpuRecovered', { ms, reason: info.reason });
  }

  /** Destroy the GPU device to exercise the same path as a driver reset / GPU process crash. */
  async simulateGpuLoss(): Promise<{ recoveryMs: number }> {
    const done = new Deferred<number>();
    this.onRecovered = (ms) => done.resolve(ms);
    const timer = setTimeout(() => done.reject(new Error('GPU recovery timed out after 15s')), 15_000);
    this.renderer.device.destroy();
    try {
      return { recoveryMs: Math.round(await done.promise) };
    } finally {
      clearTimeout(timer);
      this.onRecovered = null;
    }
  }

  /**
   * Diagnostic: decode a frame range with a fresh VideoDecoder fed straight through in decode
   * order (no lanes, no cache), then flush. Reports frames the decoder never returned.
   */
  async debugDecode(p: { assetId: string; from: number; to: number; queue: number; hardware: boolean; flushAtEnd: boolean; lowLatency?: boolean }) {
    const a = this.assets.get(p.assetId);
    if (!a) throw new Error(`unknown asset ${p.assetId}`);
    const outputs: number[] = [];
    let error: string | null = null;
    const dec = new VideoDecoder({
      output: (vf) => {
        outputs.push(a.frameOfRawPts.get(vf.timestamp) ?? -1);
        vf.close();
      },
      error: (e) => {
        error = errorInfo(e).message;
      },
    });
    dec.configure({ ...a.decoderConfig, hardwareAcceleration: p.hardware ? 'prefer-hardware' : 'prefer-software', optimizeForLatency: p.lowLatency ?? true });
    const startD = a.startFor(p.from);
    let lastD = startD;
    for (let f = p.from; f <= p.to; f++) lastD = Math.max(lastD, a.frameToDecode[f]);
    const first = await a.sink.getKeyPacket(a.metaPackets[startD].timestamp);
    if (!first) throw new Error('no start packet');
    let fed = 0;
    const t0 = performance.now();
    for await (const pkt of a.sink.packets(first)) {
      const d = a.seqToDecode.get(pkt.sequenceNumber) ?? -1;
      if (d > lastD || error) break;
      while (dec.decodeQueueSize > p.queue) await new Promise((r) => dec.addEventListener('dequeue', r, { once: true }));
      dec.decode(new EncodedVideoChunk({ type: fed === 0 ? 'key' : pkt.type, timestamp: pkt.microsecondTimestamp, duration: pkt.microsecondDuration, data: pkt.data }));
      fed++;
    }
    const beforeFlush = outputs.length;
    if (p.flushAtEnd && !error) await dec.flush().catch((e) => (error = errorInfo(e).message));
    const ms = performance.now() - t0;
    if (dec.state !== 'closed') dec.close();
    const startPts = a.rawPtsOfDecode[startD];
    const expected: number[] = [];
    for (let d = startD; d <= lastD; d++) if (a.rawPtsOfDecode[d] >= startPts) expected.push(a.decodeToFrame[d]);
    const got = new Set(outputs);
    const missing = expected.filter((f) => !got.has(f)).sort((x, y) => x - y);
    let outOfOrder = 0;
    for (let i = 1; i < outputs.length; i++) if (outputs[i] < outputs[i - 1]) outOfOrder++;
    return { fed, outputs: outputs.length, outputsBeforeFlush: beforeFlush, expected: expected.length, missing: missing.slice(0, 50), missingCount: missing.length, outOfOrder, unknown: outputs.filter((x) => x < 0).length, error, ms: Math.round(ms) };
  }

  clearCache(): void {
    this.cache.clear();
    this.renderer.trimPool();
  }

  /** Close every decoder session and free cached frames (between workloads, before an export). */
  releaseResources(): void {
    this.stop();
    this.provider.closeAll();
    const prev = this.displayed;
    this.displayed = null;
    if (prev) for (const e of prev.entries) this.cache.release(e);
    this.cache.clear();
    this.renderer.trimPool();
  }

  stats(): EngineStats {
    const c = this.cache;
    const r = this.renderer;
    return {
      presented: this.presented,
      cache: {
        bytes: c.bytes,
        peakBytes: c.peakBytes,
        budgetBytes: c.budgetBytes,
        entries: c.size,
        pinned: c.pinnedCount(),
        hits: c.hits,
        misses: c.misses,
        evictions: c.evictions,
      },
      gpu: {
        textureBytes: r.textureBytes,
        pooledBytes: r.pooledBytes,
        ingested: r.ingested,
        composited: r.composited,
        ingestPath: r.ingestPath,
        ingestFallbackReason: r.ingestFallbackReason,
        validationErrors: r.validationErrors,
        lastValidationError: r.lastValidationError,
        recoveries: [...this.recoveries],
      },
      provider: this.provider.stats(),
    };
  }

  laneStats(): LaneStats[] {
    return this.provider.laneStats();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.gcTimer) clearInterval(this.gcTimer);
    this.provider.closeAll();
    this.cache.clear();
    for (const a of this.assets.values()) a.dispose();
    this.assets.clear();
    this.renderer.destroy();
  }
}

function overlaps(a: Rect, b: Rect): boolean {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

async function probeAnimationFrame(): Promise<boolean> {
  if (typeof requestAnimationFrame !== 'function') return false;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 250);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
