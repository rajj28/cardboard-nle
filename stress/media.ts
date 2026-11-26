/**
 * Synthetic, verifiable test media rendered with ffmpeg + libx264.
 *
 * Every frame carries a barcode (src/engine/barcode.ts) with its frame index and source id, so
 * the stress test can prove which frame is on screen or in an exported file. The sources cover
 * the GOP structures that make browser seeking hard: B-frames, long GOPs, open GOPs, and 4K.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BARCODE_CELLS, barcodeGeometry } from '../src/engine/barcode';
import { MEDIA_DIR, run, tool } from './tools';

export interface MediaSpec {
  id: string;
  sourceId: number;
  width: number;
  height: number;
  fps: number;
  seconds: number;
  gop: number;
  bframes: number;
  openGop: boolean;
  bitrateMbps: number;
  note: string;
}

export const MEDIA: MediaSpec[] = [
  { id: 'a', sourceId: 1, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 30, bframes: 2, openGop: false, bitrateMbps: 12, note: '1 s closed GOP, B-frames (phone-like)' },
  { id: 'b', sourceId: 2, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 120, bframes: 3, openGop: true, bitrateMbps: 12, note: '4 s open GOP, B-frames (screen-recording-like)' },
  { id: 'c', sourceId: 3, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 60, bframes: 0, openGop: false, bitrateMbps: 12, note: '2 s GOP, no B-frames (realtime encoder)' },
  { id: 'd', sourceId: 4, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 30, bframes: 2, openGop: false, bitrateMbps: 12, note: '1 s closed GOP, B-frames' },
  { id: 'f', sourceId: 6, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 60, bframes: 2, openGop: false, bitrateMbps: 12, note: '2 s closed GOP, B-frames (camera-like)' },
  { id: 'g', sourceId: 7, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 90, bframes: 1, openGop: true, bitrateMbps: 12, note: '3 s open GOP, B-frames' },
  { id: 'h', sourceId: 8, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 15, bframes: 0, openGop: false, bitrateMbps: 12, note: '0.5 s GOP, no B-frames' },
  { id: 'i', sourceId: 9, width: 1920, height: 1080, fps: 30, seconds: 30, gop: 45, bframes: 3, openGop: false, bitrateMbps: 12, note: '1.5 s closed GOP, 3 B-frames' },
  { id: 'e4k', sourceId: 5, width: 3840, height: 2160, fps: 30, seconds: 10, gop: 60, bframes: 2, openGop: false, bitrateMbps: 40, note: '4K, 2 s GOP, B-frames (camera-like)' },
];

/** The 1080p sources, used for multi-track scenarios. */
export const HD_IDS = MEDIA.filter((m) => m.height === 1080).map((m) => m.id);

export interface ManifestEntry extends MediaSpec {
  file: string;
  frames: number;
  bytes: number;
  hash: string;
  keyframes: number;
}

export interface Manifest {
  generatedWith: string;
  files: ManifestEntry[];
}

function specHash(s: MediaSpec): string {
  return crypto.createHash('sha1').update(JSON.stringify({ ...s, v: 3 })).digest('hex').slice(0, 10);
}

/** ffmpeg filter chain: moving test pattern, temporal noise (realistic bitrate), then the barcode. */
function filterChain(s: MediaSpec): string {
  const { cell, pad, box } = barcodeGeometry(s.width);
  const f: string[] = [`hue=h=${(s.sourceId * 67) % 360}`, 'noise=alls=14:allf=t'];
  f.push(`drawbox=x=0:y=0:w=${BARCODE_CELLS * cell}:h=${cell}:color=black:t=fill`);
  const checksum = `mod(mod(n,16)+mod(floor(n/16),16)+mod(floor(n/256),16)+mod(floor(n/4096),16)+${s.sourceId + 5},16)`;
  for (let i = 0; i < BARCODE_CELLS; i++) {
    let enable: string | null;
    if (i < 16) enable = `mod(floor(n/${2 ** i}),2)`;
    else if (i < 20) enable = (s.sourceId >> (i - 16)) & 1 ? '1' : null;
    else enable = `mod(floor(${checksum}/${2 ** (i - 20)}),2)`;
    if (enable === null) continue;
    f.push(`drawbox=x=${i * cell + pad}:y=${pad}:w=${box}:h=${box}:color=white:t=fill:enable='${enable}'`);
  }
  f.push('format=yuv420p');
  return f.join(',');
}

async function probe(file: string): Promise<{ frames: number; keyframes: number }> {
  const r = await run(tool('ffprobe'), [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=flags', '-of', 'csv=p=0', file,
  ]);
  if (r.code !== 0) throw new Error(`ffprobe failed for ${file}: ${r.stderr}`);
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.trim());
  return { frames: lines.length, keyframes: lines.filter((l) => l.includes('K')).length };
}

async function render(s: MediaSpec, file: string): Promise<void> {
  const rate = `${s.bitrateMbps}M`;
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${s.width}x${s.height}:rate=${s.fps}:duration=${s.seconds}`,
    '-vf', filterChain(s),
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-g', String(s.gop), '-keyint_min', String(s.gop), '-sc_threshold', '0', '-bf', String(s.bframes),
    '-b:v', rate, '-maxrate', `${Math.round(s.bitrateMbps * 1.4)}M`, '-bufsize', `${s.bitrateMbps * 2}M`,
    ...(s.openGop ? ['-x264-params', 'open-gop=1'] : []),
    '-movflags', '+faststart', '-an', file,
  ];
  const r = await run(tool('ffmpeg'), args, { timeoutMs: 15 * 60_000 });
  if (r.code !== 0) throw new Error(`ffmpeg failed for ${s.id}: ${r.stderr.slice(-2000)}`);
}

export async function ensureMedia(log: (m: string) => void = console.log): Promise<Manifest> {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const manifestPath = path.join(MEDIA_DIR, 'manifest.json');
  const previous: Manifest | null = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const ffmpegVersion = (await run(tool('ffmpeg'), ['-version'])).stdout.split(/\r?\n/)[0];
  const files: ManifestEntry[] = [];
  for (const s of MEDIA) {
    const hash = specHash(s);
    const file = `src-${s.id}.mp4`;
    const full = path.join(MEDIA_DIR, file);
    const cached = previous?.files.find((f) => f.id === s.id && f.hash === hash);
    if (cached && fs.existsSync(full) && fs.statSync(full).size === cached.bytes) {
      files.push(cached);
      continue;
    }
    const t0 = Date.now();
    log(`  rendering ${file}: ${s.width}x${s.height} ${s.fps}fps ${s.seconds}s, GOP ${s.gop}${s.openGop ? ' open' : ''}, B=${s.bframes}`);
    await render(s, full);
    const p = await probe(full);
    const expected = s.fps * s.seconds;
    if (p.frames !== expected) throw new Error(`${file}: expected ${expected} frames, ffprobe counted ${p.frames}`);
    files.push({ ...s, file, frames: p.frames, keyframes: p.keyframes, bytes: fs.statSync(full).size, hash });
    log(`  ${file}: ${p.frames} frames, ${p.keyframes} keyframes, ${(fs.statSync(full).size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  const manifest: Manifest = { generatedWith: ffmpegVersion, files };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureMedia().then(
    (m) => console.log(`media ready: ${m.files.map((f) => f.file).join(', ')}`),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
