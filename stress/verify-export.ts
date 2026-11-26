import { spawn } from 'node:child_process';
import { layerLuma, readBarcode, type PixelBuffer } from '../src/engine/barcode';
import type { Rect, Timeline } from '../src/engine/timeline';
import { run, tool } from './tools';

export interface SourceInfo {
  sourceId: number;
  width: number;
  height: number;
  fps: number;
}

export interface ExportCheck {
  file: string;
  codec: string;
  profile: string;
  width: number;
  height: number;
  frames: number;
  expectedFrames: number;
  avgFrameRate: string;
  durationS: number;
  ptsMonotonic: boolean;
  ptsStepOk: boolean;
  decodeErrors: string[];
  layersChecked: number;
  mismatches: number;
  samples: { frame: number; track: number; expected: { frame: number; sourceId: number }; got: { frame: number; sourceId: number; valid: boolean } }[];
  ms: number;
}

interface Expected {
  track: number;
  rect: Rect;
  sourceId: number;
  frame: number;
  src: SourceInfo;
}

/**
 * Expected content of timeline frame `f`, computed from first principles (integer frame math on
 * clip start / in-point), deliberately not using the engine's time-based resolver.
 */
function expectedAt(t: Timeline, f: number, sources: Map<string, SourceInfo>): Expected[] {
  const out: Expected[] = [];
  t.tracks.forEach((track, ti) => {
    const clip = track.clips.find((c) => f >= c.start && f < c.start + c.length);
    if (!clip || (clip.opacity ?? 1) < 1 || (clip.rotation ?? 0) !== 0) return;
    const src = sources.get(clip.assetId);
    if (!src) throw new Error(`no source info for ${clip.assetId}`);
    out.push({ track: ti, rect: clip.rect, sourceId: src.sourceId, frame: Math.round(clip.sourceIn * src.fps) + (f - clip.start), src });
  });
  return out;
}

function decodeFrames(file: string, w: number, h: number, onFrame: (index: number, px: PixelBuffer) => void, fpsModeArgs: string[]): Promise<{ count: number; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', file, ...fpsModeArgs, '-vf', `scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'];
    const p = spawn(tool('ffmpeg'), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const size = w * h;
    let pending: Buffer = Buffer.alloc(0);
    let count = 0;
    let stderr = '';
    p.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let offset = 0;
      while (pending.length - offset >= size) {
        onFrame(count++, { data: pending.subarray(offset, offset + size), width: w, height: h, stride: w, channels: 1 });
        offset += size;
      }
      pending = offset ? pending.subarray(offset) : pending;
    });
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ count, stderr, code: code ?? -1 }));
  });
}

export async function verifyExport(file: string, t: Timeline, sources: Map<string, SourceInfo>): Promise<ExportCheck> {
  const t0 = Date.now();
  const ffprobe = tool('ffprobe');
  const probe = await run(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,profile,width,height,avg_frame_rate:format=duration',
    '-of', 'json', file,
  ]);
  if (probe.code !== 0) throw new Error(`ffprobe failed: ${probe.stderr}`);
  const info = JSON.parse(probe.stdout) as {
    streams?: { codec_name?: string; profile?: string; width?: number; height?: number; avg_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const st = info.streams?.[0] ?? {};

  const ptsRun = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
  // Packet timestamps sorted = presentation timestamps (no decode needed; decoding happens once below).
  const times = ptsRun.stdout.split(/\r?\n/).filter((l) => l.trim()).map(Number).sort((x, y) => x - y);
  let monotonic = true;
  let stepOk = true;
  const step = 1 / t.fps;
  for (let i = 1; i < times.length; i++) {
    if (!(times[i] > times[i - 1])) monotonic = false;
    if (Math.abs(times[i] - times[i - 1] - step) > step * 0.05) stepOk = false;
  }

  const w = Math.round(t.width / 4) * 2;
  const h = Math.round(t.height / 4) * 2;
  let checked = 0;
  let mismatches = 0;
  const samples: ExportCheck['samples'] = [];
  const onFrame = (index: number, px: PixelBuffer) => {
    if (index >= t.durationFrames) return;
    for (const e of expectedAt(t, index, sources)) {
      checked++;
      const got = readBarcode(layerLuma(px, e.rect), e.src.width, e.src.height);
      if (!got.valid || got.frame !== (e.frame & 0xffff) || got.sourceId !== e.sourceId) {
        mismatches++;
        if (samples.length < 12) samples.push({ frame: index, track: e.track, expected: { frame: e.frame, sourceId: e.sourceId }, got });
      }
    }
  };
  // Keep every decoded frame as-is (no frame-rate conversion): ffmpeg >= 5.1 uses -fps_mode, older -vsync.
  let decoded = await decodeFrames(file, w, h, onFrame, ['-fps_mode', 'passthrough']);
  if (decoded.code !== 0 && /fps_mode/.test(decoded.stderr)) {
    checked = 0;
    mismatches = 0;
    samples.length = 0;
    decoded = await decodeFrames(file, w, h, onFrame, ['-vsync', 'passthrough']);
  }
  const decodeErrors = decoded.stderr.split(/\r?\n/).filter((l) => l.trim());
  if (decoded.code !== 0) decodeErrors.push(`ffmpeg exited with code ${decoded.code}`);

  return {
    file,
    codec: st.codec_name ?? '?',
    profile: st.profile ?? '?',
    width: st.width ?? 0,
    height: st.height ?? 0,
    frames: decoded.count,
    expectedFrames: t.durationFrames,
    avgFrameRate: st.avg_frame_rate ?? '?',
    durationS: Number(info.format?.duration ?? 0),
    ptsMonotonic: monotonic && times.length === t.durationFrames,
    ptsStepOk: stepOk,
    decodeErrors,
    layersChecked: checked,
    mismatches,
    samples,
    ms: Date.now() - t0,
  };
}
