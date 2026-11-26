import type { Asset } from './asset';
import type { CachedFrame } from './frame-cache';
import type { DrawLayer } from './gpu';
import { clipsInRange, resolveFrame, sourceTimeUs, type Clip, type Timeline } from './timeline';

/** One visible clip at one timeline frame, resolved to a source frame index. */
export interface Layer {
  /** Stream key: one per clip instance, so each clip keeps its own decoder run. */
  stream: string;
  clip: Clip;
  /** What gets decoded: the proxy when proxies are enabled, else the original. */
  asset: Asset;
  original: Asset;
  frame: number;
}

export interface WindowJob {
  stream: string;
  asset: Asset;
  f0: number;
  f1: number;
}

function pick(original: Asset, useProxies: boolean): Asset {
  return useProxies && original.proxy ? original.proxy : original;
}

export function layersAt(t: Timeline, assets: ReadonlyMap<string, Asset>, frame: number, useProxies: boolean): Layer[] {
  const out: Layer[] = [];
  for (const r of resolveFrame(t, frame)) {
    const original = assets.get(r.clip.assetId);
    if (!original) continue;
    out.push({ stream: r.clip.id, clip: r.clip, asset: pick(original, useProxies), original, frame: original.frameAt(r.sourceTimeUs) });
  }
  return out;
}

/**
 * Source frame ranges to decode ahead of `frame`:
 *  - clips visible in [frame, frame + lookahead]: every frame in that range;
 *  - clips that start later but within `cutLookahead`: only their first `cutPreroll` frames.
 * The second rule is cut-aware pre-roll: the incoming clip of a cut may need a long GOP decoded
 * before its first frame exists, so its decoder starts well before the cut is reached.
 */
export function windowJobs(
  t: Timeline,
  assets: ReadonlyMap<string, Asset>,
  frame: number,
  lookahead: number,
  useProxies: boolean,
  cutLookahead = lookahead,
  cutPreroll = 3,
): WindowJob[] {
  const end = Math.min(t.durationFrames - 1, frame + lookahead);
  const horizon = Math.min(t.durationFrames - 1, frame + Math.max(lookahead, cutLookahead));
  const jobs: WindowJob[] = [];
  for (const track of t.tracks) {
    for (const clip of clipsInRange(track, frame, horizon)) {
      const original = assets.get(clip.assetId);
      if (!original) continue;
      const last = clip.start + clip.length - 1;
      const a = Math.max(frame, clip.start);
      const b = clip.start <= end ? Math.min(end, last) : Math.min(last, clip.start + cutPreroll - 1);
      jobs.push({
        stream: clip.id,
        asset: pick(original, useProxies),
        f0: original.frameAt(sourceTimeUs(t, clip, a)),
        f1: original.frameAt(sourceTimeUs(t, clip, b)),
      });
    }
  }
  return jobs;
}

/** Largest on-screen size of each asset: frames are cached at display size, not source size. */
export function displaySizes(t: Timeline, width: number, height: number): Map<string, [number, number]> {
  const sizes = new Map<string, [number, number]>();
  for (const track of t.tracks) {
    for (const c of track.clips) {
      const w = Math.ceil(c.rect[2] * width);
      const h = Math.ceil(c.rect[3] * height);
      const prev = sizes.get(c.assetId);
      sizes.set(c.assetId, prev ? [Math.max(prev[0], w), Math.max(prev[1], h)] : [w, h]);
    }
  }
  return sizes;
}

export function storeSize(sizes: ReadonlyMap<string, [number, number]>, asset: Asset, fallback: [number, number]): [number, number] {
  const key = asset.isProxy ? asset.id.replace(/~proxy$/, '') : asset.id;
  const [w, h] = sizes.get(key) ?? fallback;
  const even = (x: number) => Math.max(2, Math.ceil(x / 2) * 2);
  return [even(Math.min(w, asset.width)), even(Math.min(h, asset.height))];
}

export function drawList(layers: readonly Layer[], entries: readonly CachedFrame[]): DrawLayer[] {
  return layers.map((l, i) => ({
    tex: entries[i].tex,
    rect: l.clip.rect,
    opacity: l.clip.opacity ?? 1,
    rotation: l.clip.rotation ?? 0,
  }));
}
