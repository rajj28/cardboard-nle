import type { Asset } from './asset';
import { DecoderLane, type LaneHost, type LaneStats } from './decoder-lane';
import type { CachedFrame, FrameCache } from './frame-cache';
import type { GpuRenderer } from './gpu';
import { Deferred, FrameTimeoutError, GpuLostError, SupersededError, errorInfo, frameKey } from './util';

interface Waiter {
  /** Lane decoding the frame; null when the frame is already decoded and only its upload is pending. */
  lane: DecoderLane | null;
  asset: Asset;
  frame: number;
  lookahead: number;
  attempts: number;
  deferred: Deferred<CachedFrame>;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface ProviderStats {
  lanes: number;
  lanesCreated: number;
  lanesClosed: number;
  laneSteals: number;
  laneErrors: number;
  retries: number;
  superseded: number;
  timeouts: number;
  waiters: number;
  liveFrames: number;
  peakLiveFrames: number;
  unwantedOutputs: number;
  totals: { fed: number; outputs: number; restarts: number; resets: number; flushes: number; stallExtends: number; discarded: number; refusedStarts: number; feedMs: number; outputMs: number };
  ingestMs: number;
  ingests: number;
}

/**
 * Turns "frame N of asset A for stream S" into a cached GPU texture.
 *
 * A stream is one clip instance (a playhead into one source). Each stream is pinned to a decoder
 * lane so sequential access keeps continuing the same decode run. Lanes are pooled per asset:
 * when a stream ends its lane goes idle, and a later stream on the same asset can pick it up and
 * continue from where it stopped if that is cheaper than a restart.
 */
export class FrameProvider implements LaneHost {
  readonly lanes: DecoderLane[] = [];
  private readonly streams = new Map<string, DecoderLane>();
  private readonly waiters = new Map<string, Waiter[]>();
  /** Frames decoded but still uploading (asynchronous ingest path): not cached yet, not to be decoded again. */
  private readonly ingesting = new Map<string, GpuRenderer>();
  /**
   * Concurrent decoder sessions. Hardware decoders each hold a picture pool in GPU memory; with
   * too many sessions Chromium starts failing to import VideoFrames into WebGPU (observed on an
   * Intel iGPU at ~32 sessions). 20 covers 16 visible tracks plus cut pre-roll.
   */
  maxLanes = 20;
  maxLanesPerAsset = 6;
  idleCloseMs = 3_000;
  /** A request fails after this long without any output from the decoder working on it. */
  requestTimeoutMs = 30_000;
  /** Chunks queued inside each VideoDecoder before feeding pauses (latency vs. throughput). */
  decodeQueueDepth = 6;
  timeouts = 0;

  liveFrames = 0;
  peakLiveFrames = 0;
  /** Worker-thread milliseconds spent converting decoded frames into textures. */
  ingestMs = 0;
  ingests = 0;
  lanesCreated = 0;
  lanesClosed = 0;
  laneSteals = 0;
  laneErrors = 0;
  retries = 0;
  superseded = 0;
  unwantedOutputs = 0;
  private closedTotals = { fed: 0, outputs: 0, restarts: 0, resets: 0, flushes: 0, stallExtends: 0, discarded: 0, refusedStarts: 0, feedMs: 0, outputMs: 0 };

  constructor(
    public renderer: GpuRenderer,
    readonly cache: FrameCache,
    private readonly storeSize: (asset: Asset) => [number, number],
  ) {}

  /** Resolve with a pinned cache entry for `frame`; the caller must cache.release() it. */
  request(stream: string, asset: Asset, frame: number, lookahead = 0, retainBehind = 0): Promise<CachedFrame> {
    if (frame < 0 || frame >= asset.frameCount) return Promise.reject(new RangeError(`${asset.id}: frame ${frame} out of range`));
    const hit = this.cache.get(asset.id, frame);
    if (hit) {
      hit.refs++;
      if (lookahead > 0 && frame + 1 < asset.frameCount) this.prefetch(stream, asset, frame + 1, lookahead - 1);
      return Promise.resolve(hit);
    }
    if (this.ingesting.has(frameKey(asset.id, frame))) {
      if (lookahead > 0 && frame + 1 < asset.frameCount) this.prefetch(stream, asset, frame + 1, lookahead - 1);
      return this.wait({ lane: null, asset, frame, lookahead, attempts: 0, deferred: new Deferred<CachedFrame>(), timer: null });
    }
    const lane = this.laneFor(stream, asset, frame);
    lane.setInterest(Math.max(0, frame - retainBehind), frame + lookahead);
    const w: Waiter = { lane, asset, frame, lookahead, attempts: 0, deferred: new Deferred<CachedFrame>(), timer: null };
    try {
      // ensure() may restart the run, which supersedes waiters registered before this call.
      lane.ensure(frame, frame + lookahead);
    } catch (e) {
      return Promise.reject(e);
    }
    return this.wait(w);
  }

  private wait(w: Waiter): Promise<CachedFrame> {
    this.addWaiter(w);
    // A hang detector, not a latency limit: the clock restarts whenever the lane decoding this
    // frame has produced output (a long software decode from a distant IDR is slow, not stuck).
    let seenOutputs = w.lane?.outputs ?? 0;
    const check = () => {
      w.timer = null;
      const lane = w.lane;
      if (lane && !lane.closed && lane.outputs > seenOutputs && this.hasWaiter(w)) {
        seenOutputs = lane.outputs;
        w.timer = setTimeout(check, this.requestTimeoutMs);
        return;
      }
      if (this.removeWaiter(w)) {
        this.timeouts++;
        const state = this.cache.peek(w.asset.id, w.frame) ? 'cached' : this.ingesting.has(frameKey(w.asset.id, w.frame)) ? 'uploading' : 'not cached';
        w.deferred.reject(
          new FrameTimeoutError(`frame ${w.frame} of ${w.asset.id}: no decoder progress for ${this.requestTimeoutMs} ms (${state}); ${lane ? lane.describe() : 'no lane'}`),
        );
      }
    };
    w.timer = setTimeout(check, this.requestTimeoutMs);
    void w.deferred.promise.then(
      () => clearTimeout(w.timer ?? undefined),
      () => clearTimeout(w.timer ?? undefined),
    );
    return w.deferred.promise;
  }

  private hasWaiter(w: Waiter): boolean {
    return this.waiters.get(frameKey(w.asset.id, w.frame))?.includes(w) ?? false;
  }

  /** Decode ahead without awaiting anything. */
  prefetch(stream: string, asset: Asset, from: number, count: number): void {
    const end = Math.min(asset.frameCount - 1, from + count);
    let first = -1;
    for (let g = Math.max(0, from); g <= end; g++) {
      if (!this.cache.peek(asset.id, g) && !this.ingesting.has(frameKey(asset.id, g))) {
        first = g;
        break;
      }
    }
    if (first < 0) return;
    const lane = this.laneFor(stream, asset, first);
    lane.setInterest(first, end);
    lane.ensure(first, end);
  }

  /** Streams not in `active` release their lanes (the decoder state is kept for reuse). */
  retainStreams(active: ReadonlySet<string>): void {
    for (const [stream, lane] of this.streams) {
      if (!active.has(stream)) {
        this.streams.delete(stream);
        if (lane.stream === stream) lane.stream = null;
      }
    }
  }

  /** Close lanes that have been idle for a while so hardware decoders are returned. */
  gc(now = performance.now()): void {
    for (const lane of [...this.lanes]) {
      if (lane.stream === null && now - lane.lastUse > this.idleCloseMs && !this.hasWaiters(lane)) this.closeLane(lane);
    }
  }

  private laneFor(stream: string, asset: Asset, frame: number): DecoderLane {
    const now = performance.now();
    const current = this.streams.get(stream);
    if (current && !current.closed && current.asset === asset) {
      current.lastUse = now;
      return current;
    }
    if (current) {
      this.streams.delete(stream);
      current.stream = null;
    }
    let best: DecoderLane | undefined;
    let bestCost = Infinity;
    let sameAsset = 0;
    for (const l of this.lanes) {
      if (l.asset !== asset) continue;
      sameAsset++;
      if (l.stream !== null) continue;
      const c = Math.min(l.continueCost(frame), l.restartCost(frame));
      if (c < bestCost) {
        bestCost = c;
        best = l;
      }
    }
    if (!best) {
      if (this.lanes.length < this.maxLanes && sameAsset < this.maxLanesPerAsset) {
        best = new DecoderLane(asset, this, this.decodeQueueDepth);
        this.lanes.push(best);
        this.lanesCreated++;
      } else {
        best = this.steal(asset, sameAsset >= this.maxLanesPerAsset);
      }
    }
    best.stream = stream;
    best.lastUse = now;
    this.streams.set(stream, best);
    return best;
  }

  private steal(asset: Asset, sameAssetOnly: boolean): DecoderLane {
    let victim: DecoderLane | undefined;
    for (const l of this.lanes) {
      if (sameAssetOnly && l.asset !== asset) continue;
      if (!victim || l.lastUse < victim.lastUse) victim = l;
    }
    if (!victim) throw new Error('no decoder lane available');
    this.laneSteals++;
    if (victim.stream !== null) {
      this.streams.delete(victim.stream);
      victim.stream = null;
    }
    this.rejectLaneWaiters(victim, new SupersededError(`lane ${victim.id} reassigned`));
    if (victim.asset === asset) return victim;
    this.closeLane(victim);
    const lane = new DecoderLane(asset, this, this.decodeQueueDepth);
    this.lanes.push(lane);
    this.lanesCreated++;
    return lane;
  }

  private closeLane(lane: DecoderLane): void {
    const s = lane.stats();
    const t = this.closedTotals;
    t.fed += s.fed;
    t.outputs += s.outputs;
    t.restarts += s.restarts;
    t.resets += s.resets;
    t.flushes += s.flushes;
    t.stallExtends += s.stallExtends;
    t.discarded += s.discarded;
    t.refusedStarts += s.refusedStarts;
    t.feedMs += s.feedMs;
    t.outputMs += s.outputMs;
    lane.close();
    const i = this.lanes.indexOf(lane);
    if (i >= 0) this.lanes.splice(i, 1);
    if (lane.stream !== null && this.streams.get(lane.stream) === lane) this.streams.delete(lane.stream);
    this.lanesClosed++;
  }

  private addWaiter(w: Waiter): void {
    const key = frameKey(w.asset.id, w.frame);
    const list = this.waiters.get(key);
    if (list) list.push(w);
    else this.waiters.set(key, [w]);
  }

  private removeWaiter(w: Waiter): boolean {
    const key = frameKey(w.asset.id, w.frame);
    const list = this.waiters.get(key);
    const i = list ? list.indexOf(w) : -1;
    if (!list || i < 0) return false;
    list.splice(i, 1);
    if (!list.length) this.waiters.delete(key);
    return true;
  }

  private takeLaneWaiters(lane: DecoderLane): Waiter[] {
    const out: Waiter[] = [];
    for (const [key, list] of this.waiters) {
      const keep = list.filter((w) => w.lane !== lane);
      if (keep.length !== list.length) {
        for (const w of list) if (w.lane === lane) out.push(w);
        if (keep.length) this.waiters.set(key, keep);
        else this.waiters.delete(key);
      }
    }
    return out;
  }

  private rejectLaneWaiters(lane: DecoderLane, reason: Error): void {
    for (const w of this.takeLaneWaiters(lane)) {
      if (reason instanceof SupersededError) this.superseded++;
      w.deferred.reject(reason);
    }
  }

  private hasWaiters(lane: DecoderLane): boolean {
    for (const list of this.waiters.values()) if (list.some((w) => w.lane === lane)) return true;
    return false;
  }

  /** Reject every outstanding request (GPU device lost, engine reset). */
  rejectAll(reason: Error): void {
    for (const list of this.waiters.values()) for (const w of list) w.deferred.reject(reason);
    this.waiters.clear();
    this.ingesting.clear();
  }

  // ---- LaneHost ----

  /** Only frames someone is blocked on, or that the caller's window needs, justify extra decoding. */
  isAwaited(lane: DecoderLane, frame: number): boolean {
    if (lane.inWindow(frame)) return true;
    const list = this.waiters.get(frameKey(lane.asset.id, frame));
    return !!list && list.some((w) => w.lane === lane);
  }

  onRunRestart(lane: DecoderLane): void {
    this.rejectLaneWaiters(lane, new SupersededError(`lane ${lane.id} restarted for a newer target`));
  }

  onFrame(lane: DecoderLane, frame: number, vf: VideoFrame): void {
    this.liveFrames++;
    if (this.liveFrames > this.peakLiveFrames) this.peakLiveFrames = this.liveFrames;
    let asyncIngest = false;
    const assetId = lane.asset.id;
    const key = frameKey(assetId, frame);
    const fail = (e: unknown) => {
      // Never let an ingest failure escape into the decoder's output callback (it would kill the
      // worker); fail the requests for this frame instead.
      const ws = this.waiters.get(key);
      this.waiters.delete(key);
      for (const w of ws ?? []) w.deferred.reject(e);
      console.error(`[provider] ingest of ${key} failed: ${errorInfo(e).message}`);
    };
    const finish = (tex: GPUTexture, t0: number) => {
      const ws = this.waiters.get(key);
      const refs = ws ? ws.length : 0;
      // Side-effect frames of a short (seek) window are speculative; for sequential readers
      // (playback, export) frames just ahead of the window are next in line, so keep them.
      const speculative = !ws && !lane.inWindow(frame) && lane.hi - lane.lo < 4;
      const entry = this.cache.put(assetId, frame, tex, this.renderer, refs, speculative);
      this.ingestMs += performance.now() - t0;
      this.ingests++;
      if (ws) {
        this.waiters.delete(key);
        for (const w2 of ws) w2.deferred.resolve(entry);
      }
    };
    try {
      const ws = this.waiters.get(key);
      if (!ws && !lane.wants(frame)) {
        this.unwantedOutputs++;
        return;
      }
      if (this.renderer.isLost) {
        // Engines recover and re-request; anywhere else a waiter would hang until its timeout.
        this.waiters.delete(key);
        for (const w of ws ?? []) w.deferred.reject(new GpuLostError('GPU device lost'));
        return;
      }
      const cached = this.cache.peek(assetId, frame);
      if (cached) {
        if (ws) {
          cached.refs += ws.length;
          this.waiters.delete(key);
          for (const w of ws) w.deferred.resolve(cached);
        }
        return;
      }
      const [w, h] = this.storeSize(lane.asset);
      const t0 = performance.now();
      const renderer = this.renderer;
      // An earlier decode of this frame is still uploading; that upload resolves the waiters.
      if (this.ingesting.has(key)) return;
      const result = renderer.ingest(vf, w, h);
      if (result instanceof Promise) {
        asyncIngest = true;
        this.ingesting.set(key, renderer);
        result.then(
          (tex) => {
            if (this.ingesting.get(key) === renderer) this.ingesting.delete(key);
            vf.close();
            this.liveFrames--;
            if (renderer !== this.renderer) {
              // Uploaded for a device that has since been replaced; requests made after the
              // recovery decode the frame again on the new device.
              renderer.release(tex);
              return;
            }
            if (renderer.isLost) {
              renderer.release(tex);
              const ws2 = this.waiters.get(key);
              this.waiters.delete(key);
              for (const w2 of ws2 ?? []) w2.deferred.reject(new GpuLostError('GPU device lost during frame upload'));
              return;
            }
            if (this.cache.peek(assetId, frame)) {
              renderer.release(tex);
              const ws2 = this.waiters.get(key);
              const e = this.cache.peek(assetId, frame);
              if (ws2 && e) {
                e.refs += ws2.length;
                this.waiters.delete(key);
                for (const w2 of ws2) w2.deferred.resolve(e);
              }
              return;
            }
            finish(tex, t0);
          },
          (e) => {
            if (this.ingesting.get(key) === renderer) this.ingesting.delete(key);
            vf.close();
            this.liveFrames--;
            if (renderer === this.renderer) fail(e);
          },
        );
        return;
      }
      finish(result, t0);
    } catch (e) {
      fail(e);
    } finally {
      if (!asyncIngest) {
        vf.close();
        this.liveFrames--;
      }
    }
  }

  onLaneError(lane: DecoderLane, error: unknown): void {
    this.laneErrors++;
    const info = errorInfo(error);
    console.warn(`[provider] lane ${lane.id} (${lane.asset.id}) decoder error: ${info.name}: ${info.message}`);
    for (const w of this.takeLaneWaiters(lane).sort((a, b) => a.frame - b.frame)) {
      if (w.attempts >= 1 || lane.closed) {
        w.deferred.reject(error);
        continue;
      }
      // One retry on a fresh decoder: transient failures (codec reclaimed, GPU process hiccup) recover.
      w.attempts++;
      this.retries++;
      try {
        lane.ensure(w.frame, w.frame + w.lookahead);
        this.addWaiter(w);
      } catch (e) {
        w.deferred.reject(e);
      }
    }
  }

  stats(): ProviderStats {
    const totals = { ...this.closedTotals };
    for (const l of this.lanes) {
      const s = l.stats();
      totals.fed += s.fed;
      totals.outputs += s.outputs;
      totals.restarts += s.restarts;
      totals.resets += s.resets;
      totals.flushes += s.flushes;
      totals.stallExtends += s.stallExtends;
      totals.discarded += s.discarded;
      totals.refusedStarts += s.refusedStarts;
      totals.feedMs += s.feedMs;
      totals.outputMs += s.outputMs;
    }
    let waiters = 0;
    for (const list of this.waiters.values()) waiters += list.length;
    return {
      lanes: this.lanes.length,
      lanesCreated: this.lanesCreated,
      lanesClosed: this.lanesClosed,
      laneSteals: this.laneSteals,
      laneErrors: this.laneErrors,
      retries: this.retries,
      superseded: this.superseded,
      timeouts: this.timeouts,
      waiters,
      liveFrames: this.liveFrames,
      peakLiveFrames: this.peakLiveFrames,
      unwantedOutputs: this.unwantedOutputs,
      totals,
      ingestMs: Math.round(this.ingestMs),
      ingests: this.ingests,
    };
  }

  laneStats(): LaneStats[] {
    return this.lanes.map((l) => l.stats());
  }

  closeAll(): void {
    this.rejectAll(new SupersededError('provider closed'));
    for (const l of [...this.lanes]) this.closeLane(l);
    this.streams.clear();
  }
}
