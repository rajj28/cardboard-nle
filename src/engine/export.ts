import { BufferTarget, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from 'mediabunny';
import { pickEncoderConfig } from './codecs';
import type { ExportInitMsg, ExportSegmentMsg, ExportWorkerMsg, Fault, PlainDecoderConfig, SegmentStats } from './export-protocol';
import type { PowerPreference } from './gpu';
import type { Timeline } from './timeline';
import { Deferred } from './util';

export interface ExportOptions {
  timeline: Timeline;
  assets: { id: string; blob: Blob; sourceId: number | null }[];
  width: number;
  height: number;
  bitrate: number;
  /** Key frame interval; segment boundaries are aligned to it. */
  gop: number;
  /** Concurrent segment workers. 1 = serial export. */
  parallelism: number;
  /**
   * Segments per worker. Each segment re-decodes every layer from the keyframe before its start
   * (up to one source GOP per layer), so more segments cost decode work; they buy finer-grained
   * retries and load balance. Default 1.
   */
  segmentsPerWorker?: number;
  powerPreference?: PowerPreference;
  cacheBudgetMB?: number;
  /** A busy worker that reports no progress for this long is considered hung and replaced. */
  watchdogMs?: number;
  maxAttempts?: number;
  /** Fault injection for resilience tests; applied to the first attempt of the given segment only. */
  faults?: ({ segment: number } & Fault)[];
  /**
   * How workers turn rendered frames into VideoFrames. Default: learned once per page by probing
   * the zero-copy canvas path with a single worker. Pass 'readback' when the caller already knows
   * WebGPU canvases fail here (the preview engine's own probe).
   */
  snapshot?: 'bitmap' | 'readback';
  onProgress?: (p: ExportProgress) => void;
}

/**
 * Whether this page can wrap a WebGPU canvas snapshot in a VideoFrame. Where it cannot, the
 * attempt resets the page's GPU channel and every device on it (other workers, the preview) is
 * lost, so the first export probes with one worker and everything after reuses the answer.
 */
let pageSnapshot: 'bitmap' | 'readback' | null = null;

export interface ExportProgress {
  totalFrames: number;
  /** Frames in finished segments. Never decreases. */
  confirmedFrames: number;
  /** Confirmed plus frames encoded by in-flight segments. Drops when an in-flight segment fails. */
  encodedFrames: number;
  lostFrames: number;
  pct: number;
  etaMs: number | null;
  elapsedMs: number;
  retries: number;
}

export interface SegmentReport extends SegmentStats {
  segment: number;
  start: number;
  end: number;
  attempts: number;
  worker: number;
}

export interface ExportResult {
  buffer: ArrayBuffer;
  bytes: number;
  ms: number;
  frames: number;
  fps: number;
  realtimeFactor: number;
  parallelism: number;
  segments: SegmentReport[];
  retries: number;
  failures: { segment: number; attempt: number; reason: string; atMs: number }[];
  encoder: { codec: string; hardware: boolean; bitrate: number };
  descriptionsMatch: boolean;
  muxMs: number;
  workerInitMs: number[];
  progress: { samples: number; confirmedMonotonic: boolean; maxPct: number; finalPct: number; minDropPct: number };
}

interface SegmentJob {
  segment: number;
  start: number;
  end: number;
  attempt: number;
}

interface SegmentResult {
  job: SegmentJob;
  worker: number;
  data: ArrayBuffer;
  index: Float64Array;
  decoderConfig: PlainDecoderConfig;
  stats: SegmentStats;
}

interface Slot {
  id: number;
  worker: Worker;
  ready: boolean;
  job: SegmentJob | null;
  encoded: number;
  rendered: number;
  /** Decoder outputs in the current segment: proof of work while no frame has been encoded yet. */
  decoded: number;
  lastProgressAt: number;
  /** Longest gap between progress updates seen on this worker once encoding was under way. */
  maxGapMs: number;
  jobStartedAt: number;
  dead: boolean;
}

function sameBytes(a?: ArrayBuffer, b?: ArrayBuffer): boolean {
  if (!a || !b) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/**
 * Parallel, self-healing export.
 *
 * The timeline is cut into GOP-aligned segments. A pool of workers renders and encodes segments
 * from a queue. A crashed worker (error event) or a hung one (no progress within watchdogMs) is
 * terminated and replaced, and its segment is re-queued. Progress is reported from encoder
 * output, never from frames submitted, so it is honest: work lost to a failure is subtracted.
 */
export async function exportTimeline(o: ExportOptions): Promise<ExportResult> {
  const t = o.timeline;
  const total = t.durationFrames;
  const fps = t.fps;
  const watchdogMs = o.watchdogMs ?? 10_000;
  const maxAttempts = o.maxAttempts ?? 3;
  const parallelism = Math.max(1, Math.floor(o.parallelism));
  const { config: encoder, hardware } = await pickEncoderConfig(o.width, o.height, fps, o.bitrate);

  const segCount = parallelism === 1 ? 1 : parallelism * (o.segmentsPerWorker ?? 1);
  const segLen = Math.max(o.gop, Math.ceil(total / segCount / o.gop) * o.gop);
  const queue: SegmentJob[] = [];
  for (let start = 0, i = 0; start < total; start += segLen, i++) queue.push({ segment: i, start, end: Math.min(total, start + segLen), attempt: 0 });
  const segmentTotal = queue.length;

  const results: (SegmentResult | undefined)[] = new Array(segmentTotal);
  const attempts = new Map<number, number>();
  const failures: ExportResult['failures'] = [];
  const workerInitMs: number[] = [];
  const slots: Slot[] = [];
  const done = new Deferred<void>();
  const t0 = performance.now();
  let confirmed = 0;
  let lost = 0;
  let retries = 0;
  let nextSlotId = 0;
  let finished = 0;
  let samples = 0;
  let maxPct = 0;
  let lastPct = 0;
  let minDropPct = 0;
  let lastConfirmed = 0;
  let confirmedMonotonic = true;
  let startFailures = 0;
  /** null until the first worker has probed it; until then that worker runs alone. */
  let snapshot: 'bitmap' | 'readback' | null = o.snapshot ?? pageSnapshot;
  const wanted = () => Math.min(parallelism, queue.length + slots.filter((s) => s.job !== null).length);
  const topUp = () => {
    while (slots.length < wanted() && (snapshot !== null || slots.length === 0)) spawn();
  };

  const progress = () => {
    let inflight = 0;
    for (const s of slots) if (s.job && !s.dead) inflight += s.encoded;
    const encoded = confirmed + inflight;
    const pct = Math.round((encoded / total) * 10000) / 100;
    const elapsedMs = performance.now() - t0;
    const rate = encoded / Math.max(elapsedMs, 1);
    samples++;
    if (confirmed < lastConfirmed) confirmedMonotonic = false;
    lastConfirmed = confirmed;
    if (pct < lastPct) minDropPct = Math.min(minDropPct, pct - lastPct);
    lastPct = pct;
    maxPct = Math.max(maxPct, pct);
    o.onProgress?.({
      totalFrames: total,
      confirmedFrames: confirmed,
      encodedFrames: encoded,
      lostFrames: lost,
      pct,
      etaMs: rate > 0 ? Math.round((total - encoded) / rate) : null,
      elapsedMs: Math.round(elapsedMs),
      retries,
    });
  };

  const fail = (slot: Slot, reason: string) => {
    if (slot.dead) return;
    slot.dead = true;
    slot.worker.terminate();
    slots.splice(slots.indexOf(slot), 1);
    const job = slot.job;
    if (job) {
      failures.push({ segment: job.segment, attempt: job.attempt, reason, atMs: Math.round(performance.now() - t0) });
      lost += slot.encoded;
      if (job.attempt + 1 >= maxAttempts) {
        done.reject(new Error(`segment ${job.segment} failed ${maxAttempts} times; last error: ${reason}`));
        return;
      }
      retries++;
      queue.unshift({ ...job, attempt: job.attempt + 1 });
    } else {
      failures.push({ segment: -1, attempt: 0, reason: `idle worker: ${reason}`, atMs: Math.round(performance.now() - t0) });
      // Workers that die before taking a job would otherwise be replaced forever.
      if (++startFailures > parallelism + 2) {
        done.reject(new Error(`export workers keep failing before taking a segment; last error: ${reason}`));
        return;
      }
    }
    progress();
    topUp();
    schedule();
  };

  const schedule = () => {
    for (const slot of slots) {
      if (slot.dead || !slot.ready || slot.job || queue.length === 0) continue;
      const job = queue.shift() as SegmentJob;
      attempts.set(job.segment, job.attempt + 1);
      slot.job = job;
      slot.encoded = 0;
      slot.rendered = 0;
      slot.decoded = 0;
      slot.lastProgressAt = performance.now();
      slot.jobStartedAt = slot.lastProgressAt;
      const fault = job.attempt === 0 ? o.faults?.find((f) => f.segment === job.segment) : undefined;
      const msg: ExportSegmentMsg = { type: 'segment', ...job, gop: o.gop, encoder, fault: fault ? { kind: fault.kind, afterFrames: fault.afterFrames } : undefined };
      slot.worker.postMessage(msg);
    }
    if (finished === segmentTotal) done.resolve();
  };

  const spawn = () => {
    const slot: Slot = {
      id: nextSlotId++,
      worker: new Worker(new URL('./export.worker.ts', import.meta.url), { type: 'module', name: `nle-export-${nextSlotId}` }),
      ready: false,
      job: null,
      encoded: 0,
      rendered: 0,
      decoded: 0,
      lastProgressAt: performance.now(),
      maxGapMs: 0,
      jobStartedAt: 0,
      dead: false,
    };
    slots.push(slot);
    slot.worker.onmessage = (ev: MessageEvent<ExportWorkerMsg>) => {
      const m = ev.data;
      if (slot.dead) return;
      if (m.type === 'ready') {
        slot.ready = true;
        workerInitMs.push(m.initMs);
        if (snapshot === null) snapshot = pageSnapshot = m.snapshot;
        schedule();
        topUp();
      } else if (m.type === 'progress') {
        if (slot.job && m.segment === slot.job.segment && m.attempt === slot.job.attempt) {
          if (m.encoded > slot.encoded || m.rendered > slot.rendered || m.decoded > slot.decoded) {
            const now = performance.now();
            if (slot.encoded > 0) slot.maxGapMs = Math.max(slot.maxGapMs, now - slot.lastProgressAt);
            slot.lastProgressAt = now;
          }
          slot.encoded = m.encoded;
          slot.rendered = m.rendered;
          slot.decoded = m.decoded;
          progress();
        }
      } else if (m.type === 'done') {
        const job = slot.job;
        if (!job || m.segment !== job.segment || m.attempt !== job.attempt) return;
        results[job.segment] = { job, worker: slot.id, data: m.data, index: m.index, decoderConfig: m.decoderConfig, stats: m.stats };
        confirmed += job.end - job.start;
        finished++;
        slot.job = null;
        slot.encoded = 0;
        progress();
        schedule();
      } else if (m.type === 'error') {
        fail(slot, `${m.error.name}: ${m.error.message}`);
      }
    };
    slot.worker.onerror = (ev) => {
      ev.preventDefault();
      fail(slot, `worker crashed: ${ev.message || 'unknown error'}`);
    };
    const init: ExportInitMsg = {
      type: 'init',
      worker: slot.id,
      assets: o.assets,
      timeline: t,
      width: o.width,
      height: o.height,
      powerPreference: o.powerPreference ?? 'default',
      cacheBudgetMB: o.cacheBudgetMB ?? 192,
      snapshot: snapshot ?? 'bitmap',
    };
    slot.worker.postMessage(init);
  };

  const watchdog = setInterval(() => {
    const now = performance.now();
    for (const slot of [...slots]) {
      if (!slot.job || slot.dead) continue;
      // Before its first encoded frame a segment is pre-rolling decoders (up to a GOP per layer,
      // slower on a loaded machine): give it a startup grace. After that the limit adapts to this
      // worker's own pace (time per frame and the longest pause seen so far): a slow machine that
      // needs 1.5 s per frame is not hung, while a fast one that suddenly stops for watchdogMs is.
      const avgFrameMs = slot.rendered > 0 ? (now - slot.jobStartedAt) / slot.rendered : 0;
      const pace = Math.max(6 * slot.maxGapMs, 10 * avgFrameMs);
      const limit = slot.encoded === 0 ? Math.max(watchdogMs * 4, 15_000) : Math.max(watchdogMs, Math.min(60_000, pace));
      if (now - slot.lastProgressAt > limit) fail(slot, `watchdog: no progress for ${Math.round(now - slot.lastProgressAt)}ms (limit ${Math.round(limit)}ms)`);
    }
  }, 200);

  try {
    topUp();
    await done.promise;
  } finally {
    clearInterval(watchdog);
    for (const s of slots) s.worker.terminate();
  }
  const renderMs = performance.now() - t0;

  // ---- mux: segments are GOP-aligned, so their packet streams concatenate cleanly.
  const tm = performance.now();
  const ordered = results as SegmentResult[];
  const first = ordered[0];
  const descriptionsMatch = ordered.every((r) => r.decoderConfig.codec === first.decoderConfig.codec && sameBytes(r.decoderConfig.description, first.decoderConfig.description));
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source, { frameRate: fps });
  await output.start();
  let meta: EncodedVideoChunkMetadata | undefined = {
    decoderConfig: {
      codec: first.decoderConfig.codec,
      codedWidth: first.decoderConfig.codedWidth ?? o.width,
      codedHeight: first.decoderConfig.codedHeight ?? o.height,
      description: first.decoderConfig.description,
      colorSpace: first.decoderConfig.colorSpace,
    },
  };
  for (const r of ordered) {
    const idx = r.index;
    for (let i = 0; i < idx.length; i += 5) {
      const packet = new EncodedPacket(new Uint8Array(r.data, idx[i + 2], idx[i + 3]), idx[i + 4] ? 'key' : 'delta', idx[i] / 1e6, idx[i + 1] / 1e6);
      await source.add(packet, meta);
      meta = undefined;
    }
  }
  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error('muxer produced no output');
  const muxMs = performance.now() - tm;
  const ms = performance.now() - t0;

  return {
    buffer,
    bytes: buffer.byteLength,
    ms: Math.round(ms),
    frames: total,
    fps: Math.round((total / (renderMs / 1000)) * 10) / 10,
    realtimeFactor: Math.round((total / fps / (ms / 1000)) * 100) / 100,
    parallelism,
    segments: ordered.map((r) => ({
      segment: r.job.segment,
      start: r.job.start,
      end: r.job.end,
      attempts: attempts.get(r.job.segment) ?? 1,
      worker: r.worker,
      ...r.stats,
    })),
    retries,
    failures,
    encoder: { codec: encoder.codec, hardware, bitrate: o.bitrate },
    descriptionsMatch,
    muxMs: Math.round(muxMs),
    workerInitMs,
    progress: { samples, confirmedMonotonic, maxPct, finalPct: lastPct, minDropPct },
  };
}
