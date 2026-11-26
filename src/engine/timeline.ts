/** Normalized output-space rectangle: x, y, width, height in [0, 1], origin top-left. */
export type Rect = [number, number, number, number];

export interface Clip {
  id: string;
  assetId: string;
  /** First timeline frame (inclusive). */
  start: number;
  /** Length in timeline frames. */
  length: number;
  /** Source time in seconds (relative to the asset's first frame) shown at `start`. */
  sourceIn: number;
  rect: Rect;
  opacity?: number;
  /** Radians, clockwise, around the rect centre. */
  rotation?: number;
}

export interface Track {
  id: string;
  /** Sorted by start, non-overlapping. */
  clips: Clip[];
}

export interface Timeline {
  fps: number;
  width: number;
  height: number;
  durationFrames: number;
  /** Index 0 is the bottom layer. */
  tracks: Track[];
}

export interface ResolvedClip {
  trackIndex: number;
  clip: Clip;
  /** Source time in integer microseconds. */
  sourceTimeUs: number;
}

export function validateTimeline(t: Timeline): void {
  if (!(t.fps > 0)) throw new Error('timeline.fps must be > 0');
  if (!(t.width > 0 && t.height > 0)) throw new Error('timeline size must be > 0');
  if (!Number.isInteger(t.durationFrames) || t.durationFrames <= 0) throw new Error('timeline.durationFrames must be a positive integer');
  for (const track of t.tracks) {
    let end = -Infinity;
    for (const c of track.clips) {
      if (!Number.isInteger(c.start) || !Number.isInteger(c.length) || c.length <= 0) {
        throw new Error(`clip ${c.id}: start/length must be integers and length > 0`);
      }
      if (c.start < end) throw new Error(`track ${track.id}: clip ${c.id} overlaps the previous clip or is out of order`);
      if (!(c.sourceIn >= 0)) throw new Error(`clip ${c.id}: sourceIn must be >= 0`);
      end = c.start + c.length;
    }
  }
}

export function clipAt(track: Track, frame: number): Clip | undefined {
  const cs = track.clips;
  let lo = 0;
  let hi = cs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cs[mid];
    if (frame < c.start) hi = mid - 1;
    else if (frame >= c.start + c.length) lo = mid + 1;
    else return c;
  }
  return undefined;
}

/** Clips on `track` that intersect the frame range [from, to]. */
export function clipsInRange(track: Track, from: number, to: number): Clip[] {
  const cs = track.clips;
  let lo = 0;
  let hi = cs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cs[mid].start + cs[mid].length <= from) lo = mid + 1;
    else hi = mid;
  }
  const out: Clip[] = [];
  for (let i = lo; i < cs.length && cs[i].start <= to; i++) out.push(cs[i]);
  return out;
}

export function sourceTimeUs(t: Timeline, clip: Clip, frame: number): number {
  return Math.round(clip.sourceIn * 1e6 + ((frame - clip.start) * 1e6) / t.fps);
}

export function resolveFrame(t: Timeline, frame: number): ResolvedClip[] {
  const out: ResolvedClip[] = [];
  for (let i = 0; i < t.tracks.length; i++) {
    const clip = clipAt(t.tracks[i], frame);
    if (clip) out.push({ trackIndex: i, clip, sourceTimeUs: sourceTimeUs(t, clip, frame) });
  }
  return out;
}
