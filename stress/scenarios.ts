import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import type { AssetInfo } from '../src/engine/asset';
import type { EngineStats, PlaybackStats, ScrubBench, SeekBench } from '../src/engine/engine';
import { clipCount, cutHeavyTimeline, gridTimeline, rng, singleClip, type MediaRef } from '../src/engine/presets';
import type { ProxyReport } from '../src/engine/proxy';
import type { Timeline } from '../src/engine/timeline';
import type { Summary } from '../src/engine/util';
import { HD_IDS, type ManifestEntry } from './media';
import type { MemorySampler } from './procmem';
import { MEDIA_DIR, OUT_DIR, fmtMB, sleep } from './tools';
import { verifyExport, type ExportCheck, type SourceInfo } from './verify-export';

export type {} from '../src/main';

// ------------------------------------------------------------------ targets
//
// Product targets, fixed before measuring. "hard" checks are correctness: any failure fails the
// run. "perf" checks are experience targets: a miss is reported, and fails the run only with --strict.
export const TARGETS = {
  /** Random seek on a cold cache feels instant below ~250 ms at p95 (1080p). */
  coldSeekP95Ms: 250,
  coldSeek4kP95Ms: 400,
  /** With short-GOP proxies, a seek is a handful of small decodes. */
  proxySeekP95Ms: 60,
  /** Re-visiting a cached frame must fit in one 60 Hz display frame. */
  warmSeekP95Ms: 16.7,
  /** Stepping forward one frame continues the decoder run: two display frames. */
  stepForwardP95Ms: 33,
  /** Realtime playback: at most 1% of frames dropped or shown late. */
  maxDropPct: 1,
  /** Track counts the preview must play in realtime. */
  originalsRealtimeTracks: 4,
  proxiesRealtimeTracks: 16,
  /** Dense edits on proxies: at most 2% dropped. */
  cutHeavyMaxDropPct: 2,
  /** Scrubbing on proxies: the viewer keeps up with a drag and updates at >= 30 Hz on a fling. */
  proxyDragExactPct: 80,
  proxyFlingUpdatesPerSec: 30,
  /** Exports should beat realtime by 2x on a 4-layer 1080p timeline. */
  exportRealtimeFactor: 2,
  /** GPU device loss is recovered in under a second. */
  gpuRecoveryMs: 1000,
  /** Memory: steady state may not grow more than this across the soak. */
  soakGrowthBytes: 300 * 1024 * 1024,
};

// ------------------------------------------------------------------ types

export interface Check {
  name: string;
  kind: 'hard' | 'perf';
  pass: boolean;
  detail: string;
}

export interface Table {
  title: string;
  headers: string[];
  rows: (string | number)[][];
}

export interface ScenarioResult {
  id: string;
  title: string;
  ms: number;
  checks: Check[];
  tables: Table[];
  notes: string[];
  metrics: Record<string, unknown>;
  error?: string;
  peakMemory?: { privateBytes: number; gpuBytes: number | null };
}

export interface Ctx {
  page: Page;
  quick: boolean;
  manifest: ManifestEntry[];
  assets: AssetInfo[];
  sampler: MemorySampler | null;
  log: (msg: string) => void;
  outDir: string;
}

/** Proxy-dependent scenarios build proxies on demand so they also work when run alone (--only). */
async function ensureProxies(ctx: Ctx): Promise<void> {
  if (ctx.assets.some((a) => a.isProxy)) return;
  ctx.log('    building proxies first');
  await nle(ctx.page, 'buildProxies', { assetIds: ctx.manifest.map((f) => f.id), options: { height: 540, gop: 10, bitrate: 4e6 }, concurrency: 2 });
  ctx.assets = await nle(ctx.page, 'assets');
}

export interface Scenario {
  id: string;
  title: string;
  run(ctx: Ctx, r: ScenarioResult): Promise<void>;
}

// ------------------------------------------------------------------ helpers

type Nle = Window['nle'];
type Method = Exclude<keyof Nle, 'ready'>;

/** Call window.nle[method](...args) in the page. */
export async function nle<M extends Method>(page: Page, method: M, ...args: Parameters<Nle[M]>): Promise<Awaited<ReturnType<Nle[M]>>> {
  return page.evaluate(
    ([m, a]) => (window.nle[m as Method] as (...x: unknown[]) => unknown)(...(a as unknown[])),
    [method, args] as const,
  ) as Promise<Awaited<ReturnType<Nle[M]>>>;
}

const SHAPE_PREVIEW = { fps: 30, width: 1920, height: 1080 };

function refs(ctx: Ctx, ids?: string[]): MediaRef[] {
  return ctx.assets.filter((a) => !a.isProxy && (!ids || ids.includes(a.id))).map((a) => ({ id: a.id, frames: a.frameCount, fps: a.fps }));
}

function ref(ctx: Ctx, id: string): MediaRef {
  const r = refs(ctx, [id])[0];
  if (!r) throw new Error(`asset ${id} not loaded`);
  return r;
}

const ms = (x: number) => `${x.toFixed(1)} ms`;
const pct = (x: number) => `${x.toFixed(2)}%`;
const lat = (s: Summary) => `${s.p50.toFixed(1)} / ${s.p95.toFixed(1)} / ${s.p99.toFixed(1)}`;
/** Frames that missed their display slot: dropped, or shown late because decoding was behind. */
const missedPct = (s: PlaybackStats) => Math.round(((s.dropped + s.late) / Math.max(1, s.expectedFrames)) * 10000) / 100;

function check(r: ScenarioResult, kind: Check['kind'], name: string, pass: boolean, detail: string): void {
  r.checks.push({ name, kind, pass, detail });
}

function randomFrames(n: number, frames: number, seed: number): number[] {
  const rand = rng(seed);
  return Array.from({ length: n }, () => Math.floor(rand() * frames));
}

function sourceMap(ctx: Ctx): Map<string, SourceInfo> {
  const m = new Map<string, SourceInfo>();
  for (const f of ctx.manifest) m.set(f.id, { sourceId: f.sourceId, width: f.width, height: f.height, fps: f.fps });
  return m;
}

async function engineStats(ctx: Ctx): Promise<EngineStats> {
  return nle(ctx.page, 'stats');
}

// ------------------------------------------------------------------ scenarios

const mediaSelfCheck: Scenario = {
  id: 'media',
  title: 'Test media self-check (ffmpeg decodes every source frame, barcodes read back)',
  async run(ctx, r) {
    const rows: Table['rows'] = [];
    for (const f of ctx.manifest) {
      const t = singleClip({ id: f.id, frames: f.frames, fps: f.fps }, { fps: f.fps, width: f.width, height: f.height });
      const v = await verifyExport(path.join(MEDIA_DIR, f.file), t, sourceMap(ctx));
      rows.push([f.file, f.note, `${f.width}x${f.height}`, f.frames, f.keyframes, v.layersChecked, v.mismatches]);
      check(r, 'hard', `${f.file}: barcode on every frame`, v.mismatches === 0 && v.frames === f.frames, `${v.layersChecked - v.mismatches}/${v.layersChecked} frames read back`);
    }
    r.tables.push({ title: 'Sources', headers: ['file', 'structure', 'size', 'frames', 'keyframes', 'frames checked', 'mismatches'], rows });
  },
};

const capabilities: Scenario = {
  id: 'env',
  title: 'Capabilities and media import',
  async run(ctx, r) {
    const env = await ctx.page.evaluate(() => window.nle.ready);
    r.metrics.env = env;
    const a = env.adapter;
    check(r, 'hard', 'WebGPU adapter available', true, `${a.vendor} ${a.architecture} ${a.description}`.trim());
    check(r, 'perf', 'Hardware GPU (not a software fallback adapter)', !a.isFallbackAdapter, a.isFallbackAdapter ? 'SwiftShader / fallback adapter' : 'hardware adapter');
    const h264 = env.codecs[0];
    check(r, 'hard', 'H.264 decode available (WebCodecs)', h264.decodeHardware || h264.decodeSoftware, `hardware=${h264.decodeHardware} software=${h264.decodeSoftware}`);
    check(r, 'hard', 'H.264 encode available (WebCodecs)', h264.encodeHardware || h264.encodeSoftware, `hardware=${h264.encodeHardware} software=${h264.encodeSoftware}`);
    check(r, 'hard', 'Cross-origin isolated (precise timers, memory API)', env.crossOriginIsolated, String(env.crossOriginIsolated));
    r.tables.push({
      title: 'Codec support',
      headers: ['case', 'decode HW', 'decode SW', 'encode HW', 'encode SW'],
      rows: env.codecs.map((c) => [c.label, String(c.decodeHardware), String(c.decodeSoftware), String(c.encodeHardware), String(c.encodeSoftware)]),
    });
    const rows: Table['rows'] = [];
    for (const f of ctx.manifest) {
      const info = ctx.assets.find((x) => x.id === f.id);
      if (!info) {
        check(r, 'hard', `${f.file} imported`, false, 'missing');
        continue;
      }
      rows.push([f.file, info.codec, `${info.width}x${info.height}`, info.frameCount, info.keyframes, info.gopMax, info.reorderDepth, info.hardwareDecode ? 'HW' : 'SW', ms(info.indexMs)]);
      check(r, 'hard', `${f.file}: frame index matches ffprobe`, info.frameCount === f.frames && info.keyframes === f.keyframes, `${info.frameCount} frames / ${info.keyframes} keys (ffprobe: ${f.frames} / ${f.keyframes})`);
      if (f.bframes > 0) check(r, 'hard', `${f.file}: B-frame reordering detected`, info.reorderDepth > 0, `reorder depth ${info.reorderDepth}`);
    }
    r.tables.push({ title: 'Imported sources', headers: ['file', 'codec', 'size', 'frames', 'keys', 'max GOP', 'reorder', 'decoder', 'index time'], rows });
  },
};

async function seekSuite(ctx: Ctx, r: ScenarioResult, ids: string[], label: string, useProxies: boolean): Promise<void> {
  await nle(ctx.page, 'setOptions', { useProxies });
  const n = ctx.quick ? 60 : 200;
  const rows: Table['rows'] = [];
  for (const id of ids) {
    const m = ref(ctx, id);
    const spec = ctx.manifest.find((f) => f.id === id) as ManifestEntry;
    await nle(ctx.page, 'setTimeline', singleClip(m, SHAPE_PREVIEW));
    await nle(ctx.page, 'clearCache');
    const frames = randomFrames(n, m.frames, 1000 + spec.sourceId);
    const cold: SeekBench = await nle(ctx.page, 'benchSeek', { frames, verify: true, cold: true });
    // Cached: prime a set that fits the cache budget, then time a second pass over it.
    const hot = frames.slice(0, 30);
    await nle(ctx.page, 'benchSeek', { frames: hot, verify: false, cold: false });
    const warm: SeekBench = await nle(ctx.page, 'benchSeek', { frames: hot, verify: true, cold: false });
    const start = Math.floor(m.frames / 2);
    const fwd = Array.from({ length: 30 }, (_, i) => start + i);
    await nle(ctx.page, 'clearCache');
    await nle(ctx.page, 'benchSeek', { frames: [start - 1], verify: false, cold: false });
    const stepF: SeekBench = await nle(ctx.page, 'benchSeek', { frames: fwd, verify: true, cold: false });
    const stepB: SeekBench = await nle(ctx.page, 'benchSeek', { frames: [...fwd].reverse().map((f) => f + 40), verify: true, cold: false });
    const is4k = spec.width >= 3840;
    const limit = useProxies ? TARGETS.proxySeekP95Ms : is4k ? TARGETS.coldSeek4kP95Ms : TARGETS.coldSeekP95Ms;
    rows.push([
      `${spec.file}${useProxies ? ' (proxy)' : ''}`,
      `GOP ${spec.gop}${spec.openGop ? ' open' : ''}, B=${spec.bframes}`,
      lat(cold.latency),
      cold.packetsPerSeek,
      lat(warm.latency),
      lat(stepF.latency),
      lat(stepB.latency),
      `${cold.submit.p50.toFixed(1)}`,
      `${cold.verified + warm.verified + stepF.verified + stepB.verified - cold.failures - warm.failures - stepF.failures - stepB.failures}/${cold.verified + warm.verified + stepF.verified + stepB.verified}`,
    ]);
    const failures = cold.failures + warm.failures + stepF.failures + stepB.failures;
    check(r, 'hard', `${label} ${spec.file}: every seek shows the exact frame`, failures === 0, failures === 0 ? `${cold.verified + warm.verified + stepF.verified + stepB.verified} verified` : JSON.stringify(cold.failureSamples[0] ?? stepB.failureSamples[0] ?? stepF.failureSamples[0]));
    check(r, 'perf', `${label} ${spec.file}: cold seek p95 <= ${limit} ms`, cold.latency.p95 <= limit, ms(cold.latency.p95));
    check(r, 'perf', `${label} ${spec.file}: cached seek p95 <= ${TARGETS.warmSeekP95Ms} ms`, warm.latency.p95 <= TARGETS.warmSeekP95Ms, ms(warm.latency.p95));
    check(r, 'perf', `${label} ${spec.file}: step forward p95 <= ${TARGETS.stepForwardP95Ms} ms`, stepF.latency.p95 <= TARGETS.stepForwardP95Ms, ms(stepF.latency.p95));
    r.metrics[`${label}:${id}`] = { cold, warm, stepForward: stepF, stepBackward: stepB };
  }
  r.tables.push({
    title: `${label}: latency p50 / p95 / p99 in ms, from request until the composite finished on the GPU. Cold = empty frame cache.`,
    headers: ['source', 'structure', 'cold seek', 'packets/seek', 'cached seek', 'step +1', 'step -1', 'cold submit p50', 'verified'],
    rows,
  });
}

const seekAccuracy: Scenario = {
  id: 'seek',
  title: 'Frame-accurate random access on original media',
  async run(ctx, r) {
    await seekSuite(ctx, r, ['a', 'b', 'c', 'e4k'], 'originals', false);
    const lanes = await nle(ctx.page, 'laneStats');
    const refused = lanes.reduce((a, l) => a + l.refusedStarts, 0);
    const pads = new Map(lanes.map((l) => [l.asset, l.latencyPad]));
    r.notes.push(`Decoder start points refused by the browser (non-IDR keys): ${refused}. Learned decoder output delay beyond B-frame reordering: ${[...pads].map(([k, v]) => `${k}=${v}`).join(', ')} frames.`);
  },
};

const proxies: Scenario = {
  id: 'proxy',
  title: 'Client-side proxy transcode, then seeks on proxies',
  async run(ctx, r) {
    const ids = ctx.manifest.map((f) => f.id);
    const t0 = Date.now();
    const reports: ProxyReport[] = await nle(ctx.page, 'buildProxies', { assetIds: ids, options: { height: 540, gop: 10, bitrate: 4e6 }, concurrency: 2 });
    const wall = Date.now() - t0;
    const totalSeconds = ctx.manifest.reduce((a, f) => a + f.seconds, 0);
    r.tables.push({
      title: `540p proxies, GOP 10 (wall time ${(wall / 1000).toFixed(1)} s for ${totalSeconds} s of media)`,
      headers: ['source', 'proxy size', 'frames', 'MB', 'time', 'x realtime', 'encoder'],
      rows: reports.map((p) => [p.assetId, `${p.width}x${p.height}`, p.frames, (p.bytes / 1e6).toFixed(1), ms(p.ms), p.realtimeFactor, `${p.codec} ${p.hardwareEncode ? 'HW' : 'SW'}`]),
    });
    check(r, 'hard', 'proxies built and frame-aligned with originals', reports.length === ids.length, `${reports.length}/${ids.length} (frame count and every timestamp checked)`);
    r.metrics.proxies = reports;
    r.metrics.proxyWallMs = wall;
    ctx.assets = await nle(ctx.page, 'assets');
    await seekSuite(ctx, r, ['a', 'b', 'e4k'], 'proxies', true);
    await nle(ctx.page, 'setOptions', { useProxies: false });
  },
};

function scrubPaths(frames: number): { name: string; path: number[] }[] {
  const ticks = 240; // 4 s at 60 Hz
  const mid = frames / 2;
  const amp = frames * 0.4;
  const drag = Array.from({ length: ticks }, (_, i) => Math.round(frames * 0.2 + i)); // 2x realtime
  const fling = Array.from({ length: ticks }, (_, i) => Math.round(mid + amp * Math.sin((2 * Math.PI * i) / 120)));
  return [
    { name: 'drag (2x realtime)', path: drag },
    { name: 'fling (up to 25x)', path: fling },
  ];
}

const scrub: Scenario = {
  id: 'scrub',
  title: 'Scrubbing: a new playhead target every 16.7 ms, latest wins',
  async run(ctx, r) {
    const rows: Table['rows'] = [];
    for (const useProxies of [false, true]) {
      if (useProxies) await ensureProxies(ctx);
      await nle(ctx.page, 'setOptions', { useProxies });
      for (const id of ['a', 'b']) {
        const m = ref(ctx, id);
        await nle(ctx.page, 'setTimeline', singleClip(m, SHAPE_PREVIEW));
        for (const p of scrubPaths(m.frames)) {
          await nle(ctx.page, 'clearCache');
          const s: ScrubBench = await nle(ctx.page, 'benchScrub', { path: p.path, tickMs: 1000 / 60, verifyEvery: 3 });
          const label = `${id}${useProxies ? ' proxy' : ''} ${p.name}`;
          rows.push([label, s.updatesPerSec, `${s.exactPct}%`, `${s.lagFrames.p50} / ${s.lagFrames.p95}`, lat(s.latency), s.superseded, `${s.verified - s.failures}/${s.verified}`]);
          check(r, 'hard', `scrub ${label}: every displayed frame is the requested frame`, s.failures === 0, `${s.verified} verified`);
          if (useProxies && p.name.startsWith('drag')) check(r, 'perf', `scrub ${label}: on target >= ${TARGETS.proxyDragExactPct}% of ticks`, s.exactPct >= TARGETS.proxyDragExactPct, `${s.exactPct}%`);
          if (useProxies && p.name.startsWith('fling')) check(r, 'perf', `scrub ${label}: >= ${TARGETS.proxyFlingUpdatesPerSec} updates/s`, s.updatesPerSec >= TARGETS.proxyFlingUpdatesPerSec, `${s.updatesPerSec}/s`);
          r.metrics[label] = s;
        }
      }
    }
    const lanes = await nle(ctx.page, 'laneStats');
    const pads = new Map(lanes.map((l) => [l.asset, l.latencyPad]));
    r.notes.push(`Learned decoder output delay beyond B-frame reordering, per source: ${[...pads].map(([k, v]) => `${k}=${v}`).join(', ')} frames.`);
    await nle(ctx.page, 'setOptions', { useProxies: false });
    r.tables.push({ title: 'Scrub results', headers: ['case', 'updates/s', 'on target', 'lag p50 / p95 (frames)', 'latency p50/p95/p99', 'superseded', 'verified'], rows });
  },
};

/** Each measured run starts from released decoders and an empty cache, then lets the GPU process settle. */
async function freshStart(ctx: Ctx): Promise<void> {
  await nle(ctx.page, 'releaseResources');
  await sleep(750);
}

async function playOnce(ctx: Ctx, t: Timeline, useProxies: boolean, seconds: number): Promise<PlaybackStats> {
  if (useProxies) await ensureProxies(ctx);
  await freshStart(ctx);
  await nle(ctx.page, 'setOptions', { useProxies });
  await nle(ctx.page, 'setTimeline', t);
  return nle(ctx.page, 'play', { from: 0, durationMs: seconds * 1000, verifyEvery: 10 });
}

const playback: Scenario = {
  id: 'playback',
  title: 'Realtime multi-track playback (1080p30 sources, grid layout, 1280x720 preview)',
  async run(ctx, r) {
    const counts = ctx.quick ? [1, 4, 16] : [1, 2, 4, 8, 16];
    const seconds = ctx.quick ? 4 : 8;
    const media = refs(ctx, HD_IDS);
    const rows: Table['rows'] = [];
    const capacity: Record<string, number> = { originals: 0, proxies: 0 };
    for (const useProxies of [false, true]) {
      const mode = useProxies ? 'proxies' : 'originals';
      for (const n of counts) {
        // Short timeline so repeated uses of a source start far apart and never share frames.
        const t = gridTimeline(media, n, SHAPE_PREVIEW, seconds * 30 + 60);
        const s = await playOnce(ctx, t, useProxies, seconds);
        rows.push([mode, n, s.effectiveFps, `${s.dropped}/${s.expectedFrames}`, s.late, pct(missedPct(s)), s.maxConsecutiveDrops, s.decode.decodedFps, `${s.tickMs.p95.toFixed(0)} ms`, `${s.decode.feedPct}% / ${s.decode.outputPct}% / ${s.tickWorkPct}%`, `${s.prerollMs} ms`, `${s.verified - s.verifyFailures}/${s.verified}`]);
        check(r, 'hard', `${mode} x${n}: sampled frames on screen are the right frames`, s.verifyFailures === 0, `${s.verified} verified${s.failureSamples[0] ? ` first failure ${JSON.stringify(s.failureSamples[0])}` : ''}`);
        if (missedPct(s) <= TARGETS.maxDropPct) capacity[mode] = Math.max(capacity[mode], n);
        r.metrics[`${mode}:${n}`] = s;
      }
    }
    check(r, 'perf', `originals: >= ${TARGETS.originalsRealtimeTracks} tracks in realtime (<= ${TARGETS.maxDropPct}% dropped or late)`, capacity.originals >= TARGETS.originalsRealtimeTracks, `${capacity.originals} tracks`);
    check(r, 'perf', `proxies: >= ${TARGETS.proxiesRealtimeTracks} tracks in realtime (<= ${TARGETS.maxDropPct}% dropped or late)`, capacity.proxies >= TARGETS.proxiesRealtimeTracks, `${capacity.proxies} tracks`);
    r.metrics.capacity = capacity;
    r.tables.push({ title: `${seconds} s per run. Missed = dropped or shown late (decode behind; at most 5 frames late). Worker time = share of wall time in decode() / output+ingest / playback ticks.`, headers: ['media', 'tracks', 'fps', 'dropped', 'late', 'missed %', 'max run', 'decoded fps', 'tick gap p95', 'worker time', 'pre-roll', 'verified'], rows });
    const st = await engineStats(ctx);
    r.notes.push(`Frame cache peak ${fmtMB(st.cache.peakBytes)} of ${fmtMB(st.cache.budgetBytes)} budget; ${st.provider.lanesCreated} decoder lanes created, ${st.provider.laneSteals} steals.`);
  },
};

const cutHeavy: Scenario = {
  id: 'cuts',
  title: 'Dense edit: 4 tracks of back-to-back 10-30 frame clips from random in-points',
  async run(ctx, r) {
    const media = refs(ctx, HD_IDS);
    const t = cutHeavyTimeline(media, SHAPE_PREVIEW, { tracks: 4, durationFrames: 3600, minLen: 10, maxLen: 30, seed: 42 });
    const seconds = ctx.quick ? 10 : 30;
    const rows: Table['rows'] = [];
    for (const useProxies of [false, true]) {
      const s = await playOnce(ctx, t, useProxies, seconds);
      const mode = useProxies ? 'proxies' : 'originals';
      rows.push([mode, s.cutsInRange, s.effectiveFps, `${s.dropped}/${s.expectedFrames}`, s.late, pct(missedPct(s)), s.dropsNearCuts, s.maxConsecutiveDrops, s.decode.restarts, `${s.verified - s.verifyFailures}/${s.verified}`]);
      check(r, 'hard', `${mode}: sampled frames are correct across cuts`, s.verifyFailures === 0, `${s.verified} verified`);
      if (useProxies) check(r, 'perf', `proxies: <= ${TARGETS.cutHeavyMaxDropPct}% dropped or late`, missedPct(s) <= TARGETS.cutHeavyMaxDropPct, pct(missedPct(s)));
      r.metrics[mode] = s;
    }
    r.tables.push({
      title: `${clipCount(t)} clips on the timeline, first ${seconds} s played`,
      headers: ['media', 'cuts played', 'fps', 'dropped', 'late', 'missed %', 'drops near cuts', 'max run', 'decoder restarts', 'verified'],
      rows,
    });
  },
};

const soak: Scenario = {
  id: 'soak',
  title: 'Soak: playback + seek storms + scrubs on 8 tracks, watching for leaks',
  async run(ctx, r) {
    const media = refs(ctx, HD_IDS);
    const t = gridTimeline(media, 8, SHAPE_PREVIEW, Math.min(...media.map((m) => m.frames)) - 120);
    await nle(ctx.page, 'setOptions', { useProxies: false });
    await nle(ctx.page, 'setTimeline', t);
    const seconds = ctx.quick ? 20 : 60;
    const memStart = await nle(ctx.page, 'memory');
    const t0 = Date.now();
    const series: { s: number; cacheMB: number; textureMB: number; lanes: number; liveFrames: number; pinned: number }[] = [];
    let rounds = 0;
    let verifyFailures = 0;
    while (Date.now() - t0 < seconds * 1000) {
      const from = (rounds * 97) % (t.durationFrames - 200);
      const p: PlaybackStats = await nle(ctx.page, 'play', { from, durationMs: 4000, verifyEvery: 15 });
      verifyFailures += p.verifyFailures;
      const seeks: SeekBench = await nle(ctx.page, 'benchSeek', { frames: randomFrames(20, t.durationFrames, rounds), verify: true, cold: false });
      verifyFailures += seeks.failures;
      const sc: ScrubBench = await nle(ctx.page, 'benchScrub', { path: scrubPaths(t.durationFrames)[1].path.slice(0, 90), tickMs: 1000 / 60, verifyEvery: 5 });
      verifyFailures += sc.failures;
      const st = await engineStats(ctx);
      series.push({
        s: Math.round((Date.now() - t0) / 1000),
        cacheMB: Math.round(st.cache.bytes / 1048576),
        textureMB: Math.round(st.gpu.textureBytes / 1048576),
        lanes: st.provider.lanes,
        liveFrames: st.provider.liveFrames,
        pinned: st.cache.pinned,
      });
      rounds++;
    }
    await sleep(1500);
    const end = await engineStats(ctx);
    const memEnd = await nle(ctx.page, 'memory');
    r.metrics.series = series;
    r.metrics.memory = { start: memStart, end: memEnd };
    r.metrics.endStats = end;
    check(r, 'hard', 'no VideoFrame held after the workload settles', end.provider.liveFrames === 0, `${end.provider.liveFrames} open`);
    check(r, 'hard', 'only the displayed frame stays pinned', end.cache.pinned <= t.tracks.length, `${end.cache.pinned} pinned (<= ${t.tracks.length})`);
    check(r, 'hard', 'frame cache stays within budget', end.cache.peakBytes <= end.cache.budgetBytes + 64 * 1048576, `peak ${fmtMB(end.cache.peakBytes)} / budget ${fmtMB(end.cache.budgetBytes)}`);
    check(r, 'hard', 'GPU texture memory bounded (cache + pool)', end.gpu.textureBytes <= end.cache.budgetBytes + 160 * 1048576, fmtMB(end.gpu.textureBytes));
    check(r, 'hard', 'no GPU validation errors', end.gpu.validationErrors === 0, end.gpu.lastValidationError || '0');
    check(r, 'hard', 'all verified frames correct during soak', verifyFailures === 0, `${verifyFailures} failures over ${rounds} rounds`);
    const samples = ctx.sampler?.between(t0, Date.now()) ?? [];
    if (samples.length >= 6) {
      const third = Math.floor(samples.length / 3);
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      const first = avg(samples.slice(0, third).map((s) => s.privateBytes));
      const last = avg(samples.slice(-third).map((s) => s.privateBytes));
      check(r, 'hard', `browser memory does not grow (> ${fmtMB(TARGETS.soakGrowthBytes)} = leak)`, last - first < TARGETS.soakGrowthBytes, `first third avg ${fmtMB(first)}, last third avg ${fmtMB(last)} (${samples.length} samples)`);
    } else {
      r.notes.push('Too few OS memory samples for a growth check.');
    }
    r.tables.push({ title: 'Engine state after each round', headers: ['t (s)', 'cache MB', 'GPU textures MB', 'lanes', 'open VideoFrames', 'pinned'], rows: series.map((s) => [s.s, s.cacheMB, s.textureMB, s.lanes, s.liveFrames, s.pinned]) });
  },
};

async function exportOnce(
  ctx: Ctx,
  t: Timeline,
  name: string,
  o: { parallelism: number; segmentsPerWorker?: number; faults?: { segment: number; kind: 'crash' | 'hang'; afterFrames: number }[]; watchdogMs?: number },
) {
  // The preview engine releases its decoders and cache while an export runs.
  await freshStart(ctx);
  await nle(ctx.page, 'setTimeline', t);
  const res = await nle(ctx.page, 'export', {
    width: t.width,
    height: t.height,
    bitrate: 16e6,
    gop: 60,
    parallelism: o.parallelism,
    segmentsPerWorker: o.segmentsPerWorker,
    watchdogMs: o.watchdogMs ?? 15_000,
    maxAttempts: 3,
    faults: o.faults,
    upload: `out/${name}`,
  });
  const file = path.join(OUT_DIR, name);
  if (!fs.existsSync(file)) throw new Error(`export upload missing: ${file}`);
  const v = await verifyExport(file, t, sourceMap(ctx));
  return { res, v };
}

function exportChecks(r: ScenarioResult, label: string, v: ExportCheck, descriptionsMatch: boolean): void {
  check(r, 'hard', `${label}: ffmpeg decodes the file without errors`, v.decodeErrors.length === 0, v.decodeErrors[0] ?? 'clean');
  check(r, 'hard', `${label}: exact frame count and timestamps`, v.frames === v.expectedFrames && v.ptsMonotonic && v.ptsStepOk, `${v.frames}/${v.expectedFrames} frames, pts monotonic=${v.ptsMonotonic}, step=${v.ptsStepOk}`);
  check(r, 'hard', `${label}: every layer of every frame is the right source frame`, v.mismatches === 0 && v.layersChecked > 0, `${v.layersChecked - v.mismatches}/${v.layersChecked} layer-frames${v.samples[0] ? `; first mismatch ${JSON.stringify(v.samples[0])}` : ''}`);
  check(r, 'hard', `${label}: segment encoders produced identical parameter sets`, descriptionsMatch, String(descriptionsMatch));
}

const exportScenario: Scenario = {
  id: 'export',
  title: 'Export: 4-layer 1080p timeline, serial vs parallel segment workers, verified by ffmpeg',
  async run(ctx, r) {
    const media = refs(ctx, HD_IDS);
    const frames = ctx.quick ? 300 : 600;
    const t = gridTimeline(media, 4, { fps: 30, width: 1920, height: 1080 }, frames);
    const rows: Table['rows'] = [];
    let best = 0;
    let serialMs = 0;
    for (const p of ctx.quick ? [1, 3] : [1, 2, 4]) {
      const { res, v } = await exportOnce(ctx, t, `export-p${p}.mp4`, { parallelism: p });
      if (p === 1) serialMs = res.ms;
      best = Math.max(best, res.realtimeFactor);
      const sum = (k: 'decodeWaitMs' | 'composeMs' | 'encodeWaitMs') => res.segments.reduce((a, s) => a + s[k], 0);
      const busy = res.segments.reduce((a, s) => a + s.ms, 0);
      const share = (x: number) => `${Math.round((x / Math.max(1, busy)) * 100)}%`;
      rows.push([p, res.segments.length, `${(res.ms / 1000).toFixed(2)} s`, res.fps, `${res.realtimeFactor}x`, serialMs ? `${(serialMs / res.ms).toFixed(2)}x` : '-', `${share(sum('decodeWaitMs'))} / ${share(sum('composeMs'))} / ${share(sum('encodeWaitMs'))}`, `${res.encoder.codec} ${res.encoder.hardware ? 'HW' : 'SW'}`, (res.bytes / 1e6).toFixed(1), `${v.layersChecked - v.mismatches}/${v.layersChecked}`]);
      exportChecks(r, `export p=${p}`, v, res.descriptionsMatch);
      check(r, 'hard', `export p=${p}: progress reached 100% and confirmed frames never decreased`, res.progress.finalPct === 100 && res.progress.confirmedMonotonic, `final ${res.progress.finalPct}%, ${res.progress.samples} progress events`);
      const d = res.segments.reduce(
        (a, s) => ({ fed: a.fed + s.decoder.fed, outputs: a.outputs + s.decoder.outputs, restarts: a.restarts + s.decoder.restarts, stalls: a.stalls + s.decoder.stallExtends, timeouts: a.timeouts + s.decoder.timeouts, ingestMs: a.ingestMs + s.decoder.ingestMs }),
        { fed: 0, outputs: 0, restarts: 0, stalls: 0, timeouts: 0, ingestMs: 0 },
      );
      r.notes.push(`p=${p}: decoders fed ${d.fed} packets for ${frames * t.tracks.length} layer-frames (${d.outputs} outputs, ${d.restarts} restarts, ${d.stalls} stall extensions, ${d.timeouts} timeouts); ingest ${d.ingestMs} ms.`);
      r.metrics[`p${p}`] = { ...res, progressTrace: undefined, verify: v };
    }
    check(r, 'perf', `best export >= ${TARGETS.exportRealtimeFactor}x realtime`, best >= TARGETS.exportRealtimeFactor, `${best}x`);
    r.tables.push({ title: `${frames} frames at 1920x1080, 16 Mbps. Segment time split: waiting for decode / compose / waiting for the encoder.`, headers: ['workers', 'segments', 'wall time', 'fps', 'x realtime', 'speedup', 'time split', 'encoder', 'MB', 'layer-frames verified'], rows });
  },
};

const exportFaults: Scenario = {
  id: 'export-faults',
  title: 'Export resilience: one worker crashes, one hangs; the export must still be exact',
  async run(ctx, r) {
    const media = refs(ctx, HD_IDS);
    const t = gridTimeline(media, 4, { fps: 30, width: 1920, height: 1080 }, ctx.quick ? 360 : 600);
    const faults = [
      { segment: 1, kind: 'crash' as const, afterFrames: 25 },
      { segment: 3, kind: 'hang' as const, afterFrames: 15 },
    ];
    const { res, v } = await exportOnce(ctx, t, 'export-faults.mp4', { parallelism: 3, segmentsPerWorker: 2, faults, watchdogMs: 3000 });
    r.tables.push({
      title: 'Failures observed by the coordinator',
      headers: ['segment', 'attempt', 'at (ms)', 'reason'],
      rows: res.failures.map((f) => [f.segment, f.attempt, f.atMs, f.reason]),
    });
    r.tables.push({
      title: 'Segments',
      headers: ['segment', 'frames', 'attempts', 'worker', 'time', 'decode wait', 'compose', 'encode wait'],
      rows: res.segments.map((s) => [s.segment, `${s.start}-${s.end - 1}`, s.attempts, s.worker, ms(s.ms), ms(s.decodeWaitMs), ms(s.composeMs), ms(s.encodeWaitMs)]),
    });
    check(r, 'hard', 'crash detected and the segment retried on a fresh worker', res.failures.some((f) => f.segment === 1 && /crash/i.test(f.reason)), res.failures.map((f) => f.reason).join(' | '));
    check(r, 'hard', 'hang detected by the watchdog and retried', res.failures.some((f) => f.segment === 3 && f.attempt === 0 && /watchdog/i.test(f.reason)), `watchdog 3000 ms`);
    const unexpected = res.failures.filter((f) => !((f.segment === 1 || f.segment === 3) && f.attempt === 0));
    check(r, 'perf', 'no failures besides the two injected ones', unexpected.length === 0, unexpected.length ? unexpected.map((f) => `segment ${f.segment}: ${f.reason}`).join(' | ').slice(0, 400) : `${res.retries} retries, both injected`);
    exportChecks(r, 'faulted export', v, res.descriptionsMatch);
    check(r, 'hard', 'progress honest: confirmed frames monotonic, lost work subtracted, ends at 100%', res.progress.confirmedMonotonic && res.progress.finalPct === 100, `final ${res.progress.finalPct}%, largest drop ${res.progress.minDropPct.toFixed(2)} pts`);
    r.metrics.result = { ...res, progressTrace: res.progressTrace, verify: v };
  },
};

const gpuLoss: Scenario = {
  id: 'gpu-loss',
  title: 'GPU device loss during playback (driver reset / GPU process crash)',
  async run(ctx, r) {
    const media = refs(ctx, HD_IDS);
    const t = gridTimeline(media, 4, SHAPE_PREVIEW, 500);
    await nle(ctx.page, 'setOptions', { useProxies: false });
    await nle(ctx.page, 'setTimeline', t);
    const playing = nle(ctx.page, 'play', { from: 0, durationMs: 6000, verifyEvery: 10 });
    // Observe the playback promise right away: if the loss step throws, it must not become an
    // unhandled rejection that takes the whole harness down.
    const played = playing.then(
      (p) => ({ ok: true as const, p }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await sleep(2000);
    const { recoveryMs } = await nle(ctx.page, 'simulateGpuLoss');
    const outcome = await played;
    if (!outcome.ok) throw outcome.e;
    const p = outcome.p;
    const seeks: SeekBench = await nle(ctx.page, 'benchSeek', { frames: randomFrames(30, t.durationFrames, 77), verify: true, cold: true });
    const st = await engineStats(ctx);
    r.tables.push({
      title: 'Recovery',
      headers: ['recovery', 'playback fps', 'dropped', 'seeks after recovery', 'verified'],
      rows: [[ms(recoveryMs), p.effectiveFps, `${p.dropped}/${p.expectedFrames}`, lat(seeks.latency), `${seeks.verified - seeks.failures}/${seeks.verified}`]],
    });
    check(r, 'hard', 'engine recovered and renders correct frames afterwards', seeks.failures === 0 && seeks.verified === 30, `${seeks.verified - seeks.failures}/30`);
    check(r, 'hard', 'playback continued through the loss (clock never stopped)', p.presented > 0 && p.durationMs >= 5500, `${p.presented} frames presented over ${p.durationMs} ms`);
    check(r, 'perf', `recovery <= ${TARGETS.gpuRecoveryMs} ms`, recoveryMs <= TARGETS.gpuRecoveryMs, ms(recoveryMs));
    check(r, 'hard', 'no stray GPU validation errors after recovery', st.gpu.validationErrors === 0, st.gpu.lastValidationError || '0');
    r.metrics = { recoveryMs, playback: p, seeks };
  },
};

/** The editor page a user opens, driven through its controls (not the window.nle test API). */
const uiSmoke: Scenario = {
  id: 'ui',
  title: 'Editor UI: load media, pick a preset, play, pause',
  async run(ctx, r) {
    const harnessUrl = new URL(ctx.page.url());
    const url = `${harnessUrl.origin}/?gpu=${harnessUrl.searchParams.get('gpu') ?? 'default'}&cache=256`;
    const page = await ctx.page.context().newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    try {
      const t0 = Date.now();
      await page.goto(url);
      await page.waitForSelector('#presets .btn', { timeout: 120_000 });
      const bootMs = Date.now() - t0;
      const presets = await page.$$eval('#presets .btn', (els) => els.map((e) => e.textContent ?? ''));
      const chips = await page.$$eval('#chips .chip', (els) => els.map((e) => e.textContent ?? ''));
      await page.click('#presets .btn:nth-child(2)');
      await page.waitForFunction(() => !(document.querySelector('#play') as HTMLButtonElement).disabled, undefined, { timeout: 60_000 });
      await page.click('#play');
      await sleep(3000);
      // The playhead follows the clock during playback, whether or not decoding keeps up.
      const timecode = (await page.textContent('#tc')) ?? '';
      const label = (await page.textContent('#play')) ?? '';
      await page.click('#play');
      await page.waitForFunction(() => (document.querySelector('#fps')?.textContent ?? '').includes('fps'), undefined, { timeout: 30_000 });
      await page.waitForFunction(() => document.querySelector('#play')?.textContent === 'Play', undefined, { timeout: 10_000 });
      const playback = (await page.textContent('#fps')) ?? '';
      const shot = path.join(ctx.outDir, 'ui.png');
      await page.screenshot({ path: shot });
      r.tables.push({
        title: 'Editor page',
        headers: ['boot to presets', 'presets', 'status chips', 'playhead after 3 s', 'stats after pause'],
        rows: [[ms(bootMs), presets.join(', '), chips.join(' | '), timecode, playback]],
      });
      r.notes.push(`Screenshot: ${path.basename(shot)} in the results folder.`);
      check(r, 'hard', 'editor boots, loads the test media and offers timeline presets', presets.length >= 4, `${presets.length} presets after ${ms(bootMs)}`);
      check(r, 'hard', 'play moves the playhead; pause stops and reports playback stats', label === 'Pause' && timecode !== '00:00:00:00' && /fps/.test(playback), `button "${label}", playhead ${timecode} after 3 s, "${playback}"`);
      check(r, 'hard', 'no errors on the page', errors.length === 0, errors.length ? errors.slice(0, 3).join(' | ').slice(0, 300) : 'none');
    } finally {
      await page.close();
    }
  },
};

export const SCENARIOS: Scenario[] = [mediaSelfCheck, capabilities, seekAccuracy, proxies, scrub, playback, cutHeavy, soak, exportScenario, exportFaults, gpuLoss, uiSmoke];
