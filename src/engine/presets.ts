import type { Clip, Rect, Timeline, Track } from './timeline';

/** What a timeline builder needs to know about a source. */
export interface MediaRef {
  id: string;
  frames: number;
  fps: number;
}

export interface TimelineShape {
  fps: number;
  width: number;
  height: number;
}

/** Deterministic PRNG (mulberry32) so stress timelines are reproducible from a seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n non-overlapping cells covering the frame, row-major. */
export function gridRects(n: number): Rect[] {
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const out: Rect[] = [];
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    out.push([c / cols, r / rows, 1 / cols, 1 / rows]);
  }
  return out;
}

/** One full-frame clip covering `frames` of a source, starting at source frame `inFrame`. */
export function singleClip(m: MediaRef, shape: TimelineShape, frames = m.frames, inFrame = 0): Timeline {
  const length = Math.min(frames, m.frames - inFrame);
  return {
    ...shape,
    durationFrames: length,
    tracks: [{ id: 't0', clips: [{ id: `c-${m.id}`, assetId: m.id, start: 0, length, sourceIn: inFrame / m.fps, rect: [0, 0, 1, 1] }] }],
  };
}

/**
 * `tracks` simultaneous clips in a grid. Tracks share sources round-robin; repeated uses of a
 * source start as far apart as possible, so no two tracks decode the same frames (a shared frame
 * would be decoded once and served from the cache, which would understate the decode load).
 */
export function gridTimeline(media: MediaRef[], tracks: number, shape: TimelineShape, durationFrames: number): Timeline {
  const rects = gridRects(tracks);
  const uses = Math.ceil(tracks / media.length);
  const out: Track[] = [];
  for (let i = 0; i < tracks; i++) {
    const m = media[i % media.length];
    const use = Math.floor(i / media.length);
    const span = Math.max(0, m.frames - durationFrames);
    const inFrame = uses > 1 ? Math.floor((use * span) / (uses - 1)) : 0;
    out.push({
      id: `t${i}`,
      clips: [{ id: `c${i}`, assetId: m.id, start: 0, length: Math.min(durationFrames, m.frames - inFrame), sourceIn: inFrame / m.fps, rect: rects[i] }],
    });
  }
  return { ...shape, durationFrames, tracks: out };
}

/**
 * A dense edit: `tracks` tracks (one grid cell each) filled with back-to-back short clips taken
 * from random sources at random in-points. Cuts on different tracks do not line up.
 */
export function cutHeavyTimeline(
  media: MediaRef[],
  shape: TimelineShape,
  opts: { tracks: number; durationFrames: number; minLen: number; maxLen: number; seed: number },
): Timeline {
  const rand = rng(opts.seed);
  const rects = gridRects(opts.tracks);
  const tracks: Track[] = [];
  for (let ti = 0; ti < opts.tracks; ti++) {
    const clips: Clip[] = [];
    let start = Math.floor(rand() * opts.minLen);
    while (start < opts.durationFrames) {
      const m = media[Math.floor(rand() * media.length)];
      const length = Math.min(opts.durationFrames - start, opts.minLen + Math.floor(rand() * (opts.maxLen - opts.minLen + 1)));
      const inFrame = Math.floor(rand() * Math.max(1, m.frames - length));
      clips.push({ id: `t${ti}c${clips.length}`, assetId: m.id, start, length, sourceIn: inFrame / m.fps, rect: rects[ti] });
      start += length;
    }
    tracks.push({ id: `t${ti}`, clips });
  }
  return { ...shape, durationFrames: opts.durationFrames, tracks };
}

export function clipCount(t: Timeline): number {
  return t.tracks.reduce((n, tr) => n + tr.clips.length, 0);
}
