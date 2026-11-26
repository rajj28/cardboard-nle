import type { EncodedPacket } from 'mediabunny';
import type { Asset } from './asset';
import { errorInfo } from './util';

/** Packets-equivalent cost of starting a new run, used to choose restart vs. continue. */
const RESTART_PENALTY = 6;
const MAX_LATENCY_PAD = 8;
/** No output for this long (steady state) => the decoder may be holding frames for reordering. */
const STALL_MS = 15;
/** The first output of a run includes decoder warm-up, so wait longer before suspecting a hold. */
const FIRST_OUTPUT_STALL_MS = 120;

export interface LaneHost {
  /** Ownership of `vf` passes to the host, which must close it synchronously. */
  onFrame(lane: DecoderLane, frame: number, vf: VideoFrame): void;
  onLaneError(lane: DecoderLane, error: unknown): void;
  onRunRestart(lane: DecoderLane): void;
  isAwaited(lane: DecoderLane, frame: number): boolean;
}

export interface LaneStats {
  id: number;
  asset: string;
  stream: string | null;
  fed: number;
  outputs: number;
  restarts: number;
  resets: number;
  softRestarts: number;
  flushes: number;
  stallExtends: number;
  discarded: number;
  errors: number;
  refusedStarts: number;
  lostFrames: number;
  latencyPad: number;
  pending: number;
  queue: number;
  /** Worker-thread ms inside VideoDecoder.decode() (includes chunk construction). */
  feedMs: number;
  /** Worker-thread ms handling decoder output (ingest included). */
  outputMs: number;
}

/** True if a length-prefixed (AVCC) H.264 access unit contains an IDR slice. */
function avcHasIdr(data: Uint8Array, lengthSize: number): boolean {
  let o = 0;
  while (o + lengthSize < data.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + data[o + i];
    if ((data[o + lengthSize] & 0x1f) === 5) return true;
    o += lengthSize + len;
  }
  return false;
}

/**
 * One WebCodecs VideoDecoder plus the state of its current "run": a stretch of packets fed in
 * decode order, starting at a key frame.
 *
 * Frame-accurate access rules:
 *  - To produce frame f, a run must start at a key at or before f in presentation order
 *    (Asset.startFor) and feed packets in decode order through f's decode index.
 *  - A run can be continued to any frame whose packet has not been fed yet. Continuing is much
 *    cheaper than a restart when the target is ahead in the same GOP (stepping, scrubbing
 *    forward, playback).
 *  - Decoders hold frames for B-frame reordering, so feeding goes `reorderDepth + latencyPad`
 *    packets past the last wanted frame. latencyPad is learned per asset when a decoder holds
 *    more frames than the stream declares.
 *  - Outputs with pts below the run's start key are broken open-GOP leading pictures; dropped.
 *  - Jumping to an IDR does not need reset()/configure(): an IDR flushes the decoder's picture
 *    buffer by itself. Only non-IDR keys (open GOP) and queued stale work force a hard reset.
 */
export class DecoderLane {
  private static seq = 0;
  readonly id = ++DecoderLane.seq;
  stream: string | null = null;
  lastUse = performance.now();
  /** The caller's window: outputs in [lo, hi] are wanted. */
  lo = 0;
  hi = -1;
  closed = false;

  fed = 0;
  outputs = 0;
  restarts = 0;
  resets = 0;
  softRestarts = 0;
  flushes = 0;
  stallExtends = 0;
  discarded = 0;
  errors = 0;
  refusedStarts = 0;
  /** Frames the decoder never returned although it had moved well past them; re-decoded. */
  lostFrames = 0;
  feedMs = 0;
  outputMs = 0;

  private decoder: VideoDecoder | null = null;
  private fedSinceConfigure = 0;
  private iter: AsyncGenerator<EncodedPacket, void, unknown> | null = null;
  private gen = 0;
  private pumping = false;
  private pumpGen = -1;
  /** Decode index of the next packet to feed; -1 when there is no continuable run. */
  private nextFeed = -1;
  private feedLimit = 0;
  /** Highest presentation index among packets this run is allowed to feed. */
  private maxFedFrame = -1;
  private runStart = -1;
  private runStartRawPts = 0;
  private runTarget = 0;
  private runFed = 0;
  private runOutputs = 0;
  /** Whether the run's first packet is an IDR (AVC only; null when unknown). An IDR is always a valid start. */
  private runStartIdr: boolean | null = null;
  private needKey = true;
  /** Restart requested without reset: decide at the first packet (IDR: keep decoder; else reset). */
  private softPending = false;
  private lastOutputAt = 0;
  /** Presentation indices fed in this run whose output has not arrived yet. */
  readonly pending = new Set<number>();
  private drainWaiter: (() => void) | null = null;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private idleChecks = 0;

  constructor(
    readonly asset: Asset,
    private readonly host: LaneHost,
    /** Chunks queued inside the VideoDecoder before feeding pauses (backpressure). */
    private readonly maxQueue = 6,
  ) {}

  /**
   * Frames this run decodes anyway (up to feedLimit) are kept unless they are behind the window:
   * dropping a decoded frame just ahead of the playhead would force a GOP restart one step later.
   * The provider caches those as speculative (evicted first).
   */
  wants(f: number): boolean {
    return f >= this.lo && f <= Math.max(this.hi, this.maxFedFrame);
  }

  /** Inside the window the caller asked for (as opposed to decoded as a side effect). */
  inWindow(f: number): boolean {
    return f >= this.lo && f <= this.hi;
  }

  setInterest(lo: number, hi: number): void {
    this.lo = lo;
    this.hi = hi;
  }

  /** Packets to decode to reach frame f by continuing the current run (Infinity if impossible). */
  continueCost(f: number): number {
    if (this.closed || this.nextFeed < 0) return Infinity;
    const d = this.asset.frameToDecode[f];
    // Leading pictures of an open GOP are broken in a run that starts at that GOP's key.
    if (this.asset.rawPtsOfDecode[d] < this.runStartRawPts) return Infinity;
    if (this.pending.has(f)) return 0;
    if (d < this.nextFeed) return Infinity;
    return d - this.nextFeed;
  }

  restartCost(f: number): number {
    return this.asset.frameToDecode[f] - this.asset.startFor(f) + RESTART_PENALTY;
  }

  /** Make sure frame f, and frames up to hiFrame, will be decoded. */
  ensure(f: number, hiFrame: number): void {
    if (this.closed) throw new Error(`lane ${this.id} is closed`);
    this.lastUse = performance.now();
    this.idleChecks = 0;
    if (this.continueCost(f) > this.restartCost(f)) this.restart(f);
    const a = this.asset;
    let maxD = a.frameToDecode[f];
    const end = Math.min(hiFrame, a.frameCount - 1);
    for (let g = f + 1; g <= end; g++) if (a.frameToDecode[g] > maxD) maxD = a.frameToDecode[g];
    this.raiseFeedLimit(Math.min(a.packetCount, maxD + 1 + a.reorderDepth + a.latencyPad));
    this.kick();
  }

  private raiseFeedLimit(limit: number): void {
    if (limit <= this.feedLimit) return;
    for (let d = Math.max(0, this.feedLimit); d < limit; d++) {
      const f = this.asset.decodeToFrame[d];
      if (f > this.maxFedFrame) this.maxFedFrame = f;
    }
    this.feedLimit = limit;
  }

  private ensureDecoder(): VideoDecoder {
    if (this.decoder && this.decoder.state !== 'closed') return this.decoder;
    const dec: VideoDecoder = new VideoDecoder({
      output: (vf) => this.onOutput(vf),
      error: (e) => {
        if (!this.closed && dec === this.decoder) this.fail(e);
      },
    });
    dec.addEventListener('dequeue', () => this.resolveDrain());
    dec.configure(this.asset.decoderConfig);
    this.decoder = dec;
    this.fedSinceConfigure = 0;
    this.needKey = true;
    this.softPending = false;
    return dec;
  }

  private hardReset(): void {
    const dec = this.decoder;
    if (!dec || dec.state !== 'configured') return;
    dec.reset();
    dec.configure(this.asset.decoderConfig);
    this.fedSinceConfigure = 0;
    this.resets++;
  }

  private restart(target: number, internal = false): void {
    const a = this.asset;
    const start = a.startFor(target);
    this.gen++;
    this.restarts++;
    this.closeIter();
    this.clearStall();
    this.resolveDrain();
    this.softPending = false;
    const dec = this.decoder;
    if (dec && dec.state === 'configured' && this.fedSinceConfigure > 0) {
      // Stale queued chunks would be decoded for nothing: drop them now. Otherwise wait for the
      // first packet to decide (an IDR needs no reset).
      if (dec.decodeQueueSize > 0) this.hardReset();
      else this.softPending = true;
    }
    this.pending.clear();
    this.needKey = true;
    this.runStart = start;
    this.runStartRawPts = a.rawPtsOfDecode[start];
    this.runTarget = target;
    this.runFed = 0;
    this.runOutputs = 0;
    this.runStartIdr = null;
    this.lastOutputAt = performance.now();
    this.nextFeed = start;
    this.feedLimit = start;
    this.maxFedFrame = -1;
    // The packet iterator is opened lazily in pump(): Mediabunny needs the real start packet.
    // An internal restart (refused start point) still serves the same requests: keep their waiters.
    if (!internal) this.host.onRunRestart(this);
  }

  private async openIter(gen: number): Promise<boolean> {
    const a = this.asset;
    const meta = a.metaPackets[this.nextFeed];
    const first = await a.sink.getKeyPacket(meta.timestamp);
    if (gen !== this.gen || this.closed) return false;
    const d = first ? a.seqToDecode.get(first.sequenceNumber) : undefined;
    if (!first || d !== this.nextFeed) throw new Error(`${a.id}: could not open packet stream at decode index ${this.nextFeed} (got ${d})`);
    this.iter = a.sink.packets(first);
    return true;
  }

  private kick(): void {
    if (this.pumping && this.pumpGen === this.gen) return;
    void this.pump(this.gen);
  }

  private async pump(gen: number): Promise<void> {
    this.pumping = true;
    this.pumpGen = gen;
    try {
      while (gen === this.gen && !this.closed && this.nextFeed >= 0 && this.nextFeed < this.feedLimit) {
        const dec = this.ensureDecoder();
        if (dec.decodeQueueSize >= this.maxQueue) {
          await this.waitDrain();
          continue;
        }
        if (!this.iter && !(await this.openIter(gen))) return;
        const it = this.iter;
        if (!it) return;
        const r = await it.next();
        if (gen !== this.gen || this.closed) return;
        if (r.done) {
          this.feedLimit = this.nextFeed;
          break;
        }
        const pkt = r.value;
        const d = this.asset.seqToDecode.get(pkt.sequenceNumber);
        if (d !== this.nextFeed) throw new Error(`${this.asset.id}: expected packet ${this.nextFeed}, demuxer returned ${d}`);
        const first = this.needKey;
        if (first) {
          const ls = this.asset.avcLengthSize;
          this.runStartIdr = ls > 0 ? avcHasIdr(pkt.data, ls) : null;
          if (this.softPending) {
            this.softPending = false;
            if (this.runStartIdr) this.softRestarts++;
            else this.hardReset();
          }
        }
        try {
          const tf = performance.now();
          dec.decode(
            new EncodedVideoChunk({
              type: first ? 'key' : pkt.type,
              timestamp: pkt.microsecondTimestamp,
              duration: pkt.microsecondDuration,
              data: pkt.data,
            }),
          );
          this.feedMs += performance.now() - tf;
        } catch (e) {
          if (first && this.runStart !== this.asset.keys[0] && this.runStartIdr !== true) {
            this.refuseStart(e);
            return;
          }
          throw e;
        }
        this.needKey = false;
        this.fedSinceConfigure++;
        // Broken open-GOP leading pictures are never awaited, so they are not tracked as pending.
        if (pkt.microsecondTimestamp >= this.runStartRawPts) this.pending.add(this.asset.decodeToFrame[d]);
        this.nextFeed++;
        this.fed++;
        this.runFed++;
      }
      if (gen !== this.gen || this.closed || this.nextFeed < 0) return;
      if (this.pending.size > 0) this.armStall(gen);
    } catch (e) {
      if (gen === this.gen && !this.closed) this.fail(e);
    } finally {
      if (this.pumpGen === gen) this.pumping = false;
    }
  }

  private onOutput(vf: VideoFrame): void {
    this.outputs++;
    const f = this.asset.frameOfRawPts.get(vf.timestamp);
    const wasPending = f !== undefined && this.pending.delete(f);
    this.resolveDrain();
    if (!wasPending || this.closed || vf.timestamp < this.runStartRawPts) {
      vf.close();
      this.discarded++;
      return;
    }
    this.runOutputs++;
    this.lastOutputAt = performance.now();
    this.asset.markGoodStart(this.runStart);
    if (!this.pumping && this.pending.size > 0) {
      this.clearStall();
      this.armStall(this.gen);
    }
    this.host.onFrame(this, f, vf);
    this.outputMs += performance.now() - this.lastOutputAt;
  }

  /** The browser refused to start decoding at this key (e.g. a non-IDR open-GOP I-frame). */
  private refuseStart(e: unknown): void {
    this.refusedStarts++;
    console.warn(
      `[lane ${this.id}] ${this.asset.id}: decoder refused packet ${this.runStart} as a start point ` +
        `(${errorInfo(e).message}); retrying from an earlier key`,
    );
    this.asset.markBadStart(this.runStart);
    const target = this.runTarget;
    this.restart(target, true);
    this.ensure(target, Math.max(target, this.hi));
  }

  /** Could this run's start key be one the browser will not decode from? Never true for an IDR. */
  private startIsSuspect(): boolean {
    const a = this.asset;
    return this.runOutputs === 0 && this.runStart !== a.keys[0] && !a.isGoodStart(this.runStart) && this.runStartIdr !== true;
  }

  private fail(e: unknown): void {
    this.errors++;
    // An error before the run produced anything, at a non-IDR key never proven decodable, is most
    // likely the browser rejecting that key as a start point. Anything else is a decoder failure.
    const suspectStart = this.startIsSuspect();
    const dec = this.decoder;
    this.decoder = null;
    try {
      if (dec && dec.state !== 'closed') dec.close();
    } catch {
      /* already closed */
    }
    this.gen++;
    this.nextFeed = -1;
    this.pending.clear();
    this.closeIter();
    this.clearStall();
    this.resolveDrain();
    if (suspectStart) {
      this.refuseStart(e);
      return;
    }
    this.host.onLaneError(this, e);
  }

  /**
   * Detects a decoder that holds frames: a frame someone needs is outstanding, nothing is left in
   * the decode queue, and no output has arrived for a while. Input still queued means the decoder
   * is busy, not holding, and is left alone. A holding decoder is fed further (and its output delay
   * learned); one that never produced anything from a non-IDR key is treated as a refused start.
   */
  private armStall(gen: number, delay?: number): void {
    if (this.stallTimer) return;
    const wait = delay ?? (this.runOutputs === 0 ? FIRST_OUTPUT_STALL_MS : STALL_MS);
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (gen !== this.gen || this.closed || this.nextFeed < 0 || this.pending.size === 0) return;
      let awaited = false;
      for (const f of this.pending) {
        if (this.host.isAwaited(this, f)) {
          awaited = true;
          break;
        }
      }
      // Keep watching while frames are held: one may become awaited later (the next export or
      // playback frame), and nothing else would notice that the decoder is sitting on it.
      if (!awaited) {
        if (++this.idleChecks < 200) this.armStall(gen, 50);
        return;
      }
      this.idleChecks = 0;
      const a = this.asset;
      const idleFor = performance.now() - this.lastOutputAt;
      const queued = this.decoder?.decodeQueueSize ?? 0;
      // Input still queued: the decoder is busy, not holding. Otherwise a short silence with
      // frames outstanding means they are held; before the first output allow for warm-up.
      if (queued > 0 || idleFor < wait) {
        this.armStall(gen);
        return;
      }
      // A run that produced nothing for a full second did not start decoding at all: some decoders
      // silently skip input until they reach a picture they accept as a start (e.g. an IDR).
      if (idleFor >= 1000 && this.startIsSuspect()) {
        this.refuseStart(new Error(`no output ${Math.round(idleFor)} ms after ${this.runFed} packets`));
        return;
      }
      if (this.nextFeed < a.packetCount) {
        // The decoder holds `pending` frames although nothing is queued: that is its output delay.
        // Learn it in one step (not +1 per stall), then feed enough to release the awaited frames.
        this.stallExtends++;
        if (this.runOutputs > 0) a.latencyPad = Math.min(MAX_LATENCY_PAD, Math.max(a.latencyPad, this.pending.size - a.reorderDepth));
        this.raiseFeedLimit(Math.min(a.packetCount, this.nextFeed + 1 + a.latencyPad));
        this.kick();
      } else {
        void this.flush(gen);
      }
    }, wait);
  }

  private clearStall(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private async flush(gen: number): Promise<void> {
    const dec = this.decoder;
    if (!dec || dec.state !== 'configured') return;
    this.flushes++;
    try {
      await dec.flush();
    } catch {
      return; // reset or closed while flushing
    }
    if (gen !== this.gen) return;
    this.needKey = true;
    this.nextFeed = -1;
  }

  private waitDrain(): Promise<void> {
    return new Promise((resolve) => {
      const prev = this.drainWaiter;
      this.drainWaiter = () => {
        prev?.();
        resolve();
      };
    });
  }

  private resolveDrain(): void {
    const w = this.drainWaiter;
    this.drainWaiter = null;
    w?.();
  }

  private closeIter(): void {
    const it = this.iter;
    this.iter = null;
    if (it) void it.return(undefined).catch(() => {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.gen++;
    this.closeIter();
    this.clearStall();
    this.resolveDrain();
    this.pending.clear();
    try {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    } catch {
      /* ignore */
    }
    this.decoder = null;
  }

  /** Diagnostics for timeouts and logs. */
  describe(): string {
    const pend = [...this.pending].sort((x, y) => x - y).slice(0, 8).join(',');
    return (
      `lane ${this.id} ${this.asset.id}: window=[${this.lo},${this.hi}] runStart=${this.runStart} target=${this.runTarget} nextFeed=${this.nextFeed} feedLimit=${this.feedLimit} ` +
      `runFed=${this.runFed} runOutputs=${this.runOutputs} pending=[${pend}] queue=${this.decoder?.decodeQueueSize ?? '-'} ` +
      `state=${this.decoder?.state ?? 'none'} pumping=${this.pumping} stall=${this.stallTimer !== null} restarts=${this.restarts} lost=${this.lostFrames} stallExtends=${this.stallExtends}`
    );
  }

  stats(): LaneStats {
    return {
      id: this.id,
      asset: this.asset.id,
      stream: this.stream,
      fed: this.fed,
      outputs: this.outputs,
      restarts: this.restarts,
      resets: this.resets,
      softRestarts: this.softRestarts,
      flushes: this.flushes,
      stallExtends: this.stallExtends,
      discarded: this.discarded,
      errors: this.errors,
      refusedStarts: this.refusedStarts,
      lostFrames: this.lostFrames,
      latencyPad: this.asset.latencyPad,
      pending: this.pending.size,
      queue: this.decoder?.decodeQueueSize ?? 0,
      feedMs: Math.round(this.feedMs),
      outputMs: Math.round(this.outputMs),
    };
  }
}
