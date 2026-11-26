import type { GpuRenderer } from './gpu';
import { frameKey } from './util';

export interface CachedFrame {
  readonly key: string;
  readonly assetId: string;
  readonly frame: number;
  readonly tex: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  /** Renderer (device) that owns the texture. */
  readonly owner: GpuRenderer;
  /** Pin count. Pinned entries are never evicted. */
  refs: number;
  removed: boolean;
}

/**
 * Byte-bounded cache of decoded frames as GPU textures, with three queues, evicted in order:
 *  - done: frames a sequential reader (playback, export) has consumed and moved past.
 *  - probation: frames decoded as a side effect of a seek (B-frame reorder, latency padding).
 *  - main: frames someone asked for (seek targets, playback/export windows). LRU.
 * A hit in done/probation promotes the frame to main. Without the split, a burst of random seeks
 * evicts the frames those seeks displayed, and a sequential reader evicts the frames it decoded
 * ahead (each consumed frame is the most recently used) and has to decode them again.
 * Map insertion order is the eviction order within each queue.
 */
export class FrameCache {
  private readonly main = new Map<string, CachedFrame>();
  private readonly probation = new Map<string, CachedFrame>();
  private readonly done = new Map<string, CachedFrame>();
  bytes = 0;
  peakBytes = 0;
  hits = 0;
  misses = 0;
  evictions = 0;
  promotions = 0;

  constructor(public budgetBytes: number) {}

  get size(): number {
    return this.main.size + this.probation.size + this.done.size;
  }

  private find(key: string): [Map<string, CachedFrame>, CachedFrame] | undefined {
    for (const q of [this.main, this.probation, this.done]) {
      const e = q.get(key);
      if (e) return [q, e];
    }
    return undefined;
  }

  get(assetId: string, frame: number): CachedFrame | undefined {
    const key = frameKey(assetId, frame);
    const found = this.find(key);
    if (!found) {
      this.misses++;
      return undefined;
    }
    const [q, e] = found;
    q.delete(key);
    if (q !== this.main) this.promotions++;
    this.main.set(key, e);
    this.hits++;
    return e;
  }

  peek(assetId: string, frame: number): CachedFrame | undefined {
    return this.find(frameKey(assetId, frame))?.[1];
  }

  /** A sequential reader is done with this frame: evict it before anything else. */
  demote(e: CachedFrame): void {
    if (e.removed) return;
    const found = this.find(e.key);
    if (!found || found[0] === this.done) return;
    found[0].delete(e.key);
    this.done.set(e.key, e);
  }

  put(assetId: string, frame: number, tex: GPUTexture, owner: GpuRenderer, initialRefs: number, speculative = false): CachedFrame {
    const key = frameKey(assetId, frame);
    const existing = this.find(key)?.[1];
    if (existing) {
      owner.release(tex);
      existing.refs += initialRefs;
      return existing;
    }
    const e: CachedFrame = {
      key,
      assetId,
      frame,
      tex,
      width: tex.width,
      height: tex.height,
      bytes: tex.width * tex.height * 4,
      owner,
      refs: initialRefs,
      removed: false,
    };
    (speculative && initialRefs === 0 ? this.probation : this.main).set(key, e);
    this.bytes += e.bytes;
    if (this.bytes > this.peakBytes) this.peakBytes = this.bytes;
    this.evict();
    return e;
  }

  release(e: CachedFrame): void {
    if (e.refs <= 0) throw new Error(`frame ${e.key} released more times than retained`);
    e.refs--;
    if (e.refs === 0 && e.removed) e.owner.release(e.tex);
  }

  private remove(e: CachedFrame): void {
    if (!this.main.delete(e.key) && !this.probation.delete(e.key)) this.done.delete(e.key);
    this.bytes -= e.bytes;
    e.removed = true;
    if (e.refs === 0) e.owner.release(e.tex);
  }

  private evict(): void {
    for (const queue of [this.done, this.probation, this.main]) {
      if (this.bytes <= this.budgetBytes) return;
      for (const e of queue.values()) {
        if (this.bytes <= this.budgetBytes) return;
        if (e.refs > 0) continue;
        this.remove(e);
        this.evictions++;
      }
    }
  }

  setBudget(bytes: number): void {
    this.budgetBytes = bytes;
    this.evict();
  }

  private all(): CachedFrame[] {
    return [...this.done.values(), ...this.probation.values(), ...this.main.values()];
  }

  /** Remove matching entries; pinned ones are freed when their last pin is released. */
  clear(predicate?: (e: CachedFrame) => boolean): void {
    for (const e of this.all()) if (!predicate || predicate(e)) this.remove(e);
  }

  /** GPU device lost: every texture is already invalid, so forget entries without pooling them. */
  dropAll(): void {
    for (const e of this.all()) e.removed = true;
    this.main.clear();
    this.probation.clear();
    this.done.clear();
    this.bytes = 0;
  }

  pinnedCount(): number {
    let n = 0;
    for (const e of this.all()) if (e.refs > 0) n++;
    return n;
  }
}

/** Await several frame requests; if any fails, unpin the ones that succeeded so nothing leaks. */
export async function acquireAll(cache: FrameCache, requests: Promise<CachedFrame>[]): Promise<CachedFrame[]> {
  const settled = await Promise.allSettled(requests);
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failure) {
    for (const s of settled) if (s.status === 'fulfilled') cache.release(s.value);
    throw failure.reason;
  }
  return settled.map((s) => (s as PromiseFulfilledResult<CachedFrame>).value);
}
