import './style.css';
import type { AssetInfo } from './engine/asset';
import { EngineClient } from './engine/client';
import type { EngineOptions, EngineStats, PlaybackStats, PlayOptions } from './engine/engine';
import { exportTimeline, type ExportOptions, type ExportProgress, type ExportResult } from './engine/export';
import type { PowerPreference } from './engine/gpu';
import { cutHeavyTimeline, gridTimeline, singleClip, type MediaRef } from './engine/presets';
import type { ProxyOptions, ProxyReport } from './engine/proxy';
import type { Timeline } from './engine/timeline';

// ------------------------------------------------------------------ boot

const params = new URLSearchParams(location.search);
const W = Number(params.get('w') ?? 1280);
const H = Number(params.get('h') ?? 720);
const powerPreference = (params.get('gpu') ?? 'default') as PowerPreference;
const cacheBudgetMB = Number(params.get('cache') ?? 512);

const $ = <T extends Element>(sel: string) => document.querySelector(sel) as T;
const client = new EngineClient();
const media = new Map<string, { blob: Blob; sourceId: number | null; name: string; info: AssetInfo | null }>();
let timeline: Timeline | null = null;
let currentFrame = 0;
let playing: Promise<PlaybackStats> | null = null;
let lastExportUrl: string | null = null;

const view = $<HTMLCanvasElement>('#view');
view.width = W;
view.height = H;
const offscreen = view.transferControlToOffscreen();
const ready = client
  .call('init', [offscreen, { cacheBudgetMB, powerPreference }], [offscreen])
  .then((env) => ({ ...env, crossOriginIsolated }));

client.on('frame', (f) => {
  currentFrame = f as number;
  drawTimeline();
});
client.on('gpuRecovered', (d) => console.warn('[ui] GPU recovered', d));
client.on('fatal', (d) => console.error('[ui] engine fatal error', d));
client.on('log', (d) => {
  const { level, text } = d as { level: 'warn' | 'error'; text: string };
  console[level](`[engine] ${text}`);
});

// ------------------------------------------------------------------ API (used by the UI and the stress harness)

interface MediaSpec {
  id: string;
  url: string;
  sourceId?: number;
  name?: string;
}

async function loadMedia(list: MediaSpec[]): Promise<AssetInfo[]> {
  const items = await Promise.all(
    list.map(async (m) => {
      const res = await fetch(m.url);
      if (!res.ok) throw new Error(`${m.url}: HTTP ${res.status}`);
      return { id: m.id, blob: await res.blob(), name: m.name ?? m.id, sourceId: m.sourceId ?? null };
    }),
  );
  return registerMedia(items);
}

async function registerMedia(items: { id: string; blob: Blob; name: string; sourceId: number | null }[]): Promise<AssetInfo[]> {
  const infos = await client.call('loadAssets', [items]);
  for (const it of items) media.set(it.id, { ...it, info: infos.find((i) => i.id === it.id) ?? null });
  return infos;
}

async function setTimeline(t: Timeline): Promise<void> {
  await client.call('setTimeline', [t]);
  timeline = t;
  currentFrame = 0;
  drawTimeline();
}

async function play(o: PlayOptions): Promise<PlaybackStats> {
  return client.call('play', [o]);
}

async function exportCurrent(
  o: Omit<ExportOptions, 'timeline' | 'assets' | 'onProgress'> & { upload?: string },
): Promise<Omit<ExportResult, 'buffer'> & { progressTrace: ExportProgress[]; url: string }> {
  if (!timeline) throw new Error('no timeline');
  const used = new Set(timeline.tracks.flatMap((t) => t.clips.map((c) => c.assetId)));
  const trace: ExportProgress[] = [];
  const env = await ready;
  const result = await exportTimeline({
    ...o,
    // Same browser, same limitation: if the preview could not present a WebGPU canvas, export
    // workers must not try the canvas path either (it would reset the page's GPU channel).
    snapshot: o.snapshot ?? (env.presentToCanvas ? undefined : 'readback'),
    timeline,
    assets: [...media].filter(([id]) => used.has(id)).map(([id, m]) => ({ id, blob: m.blob, sourceId: m.sourceId })),
    onProgress: (p) => {
      trace.push(p);
      showExportProgress(p);
    },
  });
  const { buffer, ...report } = result;
  if (o.upload) {
    const res = await fetch(`/__store/${o.upload}`, { method: 'PUT', body: buffer });
    if (!res.ok) throw new Error(`upload failed: HTTP ${res.status}`);
  }
  if (lastExportUrl) URL.revokeObjectURL(lastExportUrl);
  lastExportUrl = URL.createObjectURL(new Blob([buffer], { type: 'video/mp4' }));
  const step = Math.max(1, Math.floor(trace.length / 200));
  return { ...report, progressTrace: trace.filter((_, i) => i % step === 0 || i === trace.length - 1), url: lastExportUrl };
}

type UaMemory = { bytes: number; breakdown: { bytes: number; types: string[] }[] };

async function memory(): Promise<{ uaBytes: number | null; jsHeapBytes: number | null }> {
  const perf = performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<UaMemory>;
    memory?: { usedJSHeapSize: number };
  };
  let uaBytes: number | null = null;
  if (crossOriginIsolated && perf.measureUserAgentSpecificMemory) {
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), 15_000));
    const m = await Promise.race([perf.measureUserAgentSpecificMemory(), timeout]);
    uaBytes = m ? m.bytes : null;
  }
  return { uaBytes, jsHeapBytes: perf.memory?.usedJSHeapSize ?? null };
}

const api = {
  ready,
  loadMedia,
  setTimeline,
  assets: () => client.call('assets', []),
  setOptions: (o: Partial<EngineOptions>) => client.call('setOptions', [o]),
  seek: (frame: number, verify = false) => client.call('seek', [frame, verify]),
  scrubTo: (frame: number) => client.call('scrubTo', [frame]),
  play,
  pause: () => client.call('pause', []),
  benchSeek: (p: { frames: number[]; verify: boolean; cold: boolean }) => client.call('benchSeek', [p]),
  benchScrub: (p: { path: number[]; tickMs: number; verifyEvery: number }) => client.call('benchScrub', [p]),
  buildProxies: (p: { assetIds: string[]; options: ProxyOptions; concurrency: number }): Promise<ProxyReport[]> =>
    client.call('buildProxies', [p]),
  stats: (): Promise<EngineStats> => client.call('stats', []),
  laneStats: () => client.call('laneStats', []),
  clearCache: () => client.call('clearCache', []),
  releaseResources: () => client.call('releaseResources', []),
  debugDecode: (p: { assetId: string; from: number; to: number; queue: number; hardware: boolean; flushAtEnd: boolean; lowLatency?: boolean }) => client.call('debugDecode', [p]),
  simulateGpuLoss: () => client.call('simulateGpuLoss', []),
  export: exportCurrent,
  memory,
};

declare global {
  interface Window {
    nle: typeof api;
  }
}
window.nle = api;

// ------------------------------------------------------------------ UI

const COLORS = ['#e8c26b', '#7fb3ff', '#9fd8a8', '#f08c8c', '#c59cf4', '#6fd6d6'];
const tlCanvas = $<HTMLCanvasElement>('#timeline');
const tlCtx = tlCanvas.getContext('2d') as CanvasRenderingContext2D;

function timecode(frame: number, fps: number): string {
  const f = Math.round(fps);
  const s = Math.floor(frame / f);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(frame % f)}`;
}

function drawTimeline(): void {
  const dpr = devicePixelRatio || 1;
  const w = tlCanvas.clientWidth;
  const h = tlCanvas.clientHeight;
  if (tlCanvas.width !== w * dpr) tlCanvas.width = w * dpr;
  if (tlCanvas.height !== h * dpr) tlCanvas.height = h * dpr;
  const g = tlCtx;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  if (!timeline) return;
  const t = timeline;
  const n = t.tracks.length;
  const rowH = Math.min(22, (h - 16) / Math.max(1, n));
  const ids = [...media.keys()];
  t.tracks.forEach((track, i) => {
    const y = 8 + (n - 1 - i) * rowH;
    for (const c of track.clips) {
      const x0 = (c.start / t.durationFrames) * w;
      const x1 = ((c.start + c.length) / t.durationFrames) * w;
      g.fillStyle = COLORS[Math.max(0, ids.indexOf(c.assetId)) % COLORS.length];
      g.globalAlpha = 0.75;
      g.fillRect(x0 + 0.5, y + 1, Math.max(1, x1 - x0 - 1), rowH - 3);
    }
  });
  g.globalAlpha = 1;
  const x = (currentFrame / t.durationFrames) * w;
  g.fillStyle = '#fff';
  g.fillRect(x - 0.5, 0, 1.5, h);
  $<HTMLSpanElement>('#tc').textContent = timecode(currentFrame, t.fps);
}

function frameAtPointer(ev: PointerEvent): number {
  if (!timeline) return 0;
  const r = tlCanvas.getBoundingClientRect();
  const u = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
  return Math.min(timeline.durationFrames - 1, Math.floor(u * timeline.durationFrames));
}

let scrubbing = false;
let scrubTarget = -1;
let scrubQueued = false;
function scrub(frame: number): void {
  currentFrame = frame;
  drawTimeline();
  scrubTarget = frame;
  if (scrubQueued) return;
  scrubQueued = true;
  requestAnimationFrame(() => {
    scrubQueued = false;
    void api.scrubTo(scrubTarget).catch((e) => console.error(e));
  });
}

tlCanvas.addEventListener('pointerdown', (ev) => {
  if (!timeline) return;
  scrubbing = true;
  tlCanvas.setPointerCapture(ev.pointerId);
  void api.pause();
  scrub(frameAtPointer(ev));
});
tlCanvas.addEventListener('pointermove', (ev) => {
  if (scrubbing) scrub(frameAtPointer(ev));
});
tlCanvas.addEventListener('pointerup', () => {
  scrubbing = false;
});

const playBtn = $<HTMLButtonElement>('#play');
playBtn.addEventListener('click', async () => {
  if (!timeline) return;
  if (playing) {
    await api.pause();
    return;
  }
  playBtn.textContent = 'Pause';
  const from = currentFrame >= timeline.durationFrames - 1 ? 0 : currentFrame;
  playing = play({ from });
  try {
    const s = await playing;
    $<HTMLSpanElement>('#fps').textContent = `${s.effectiveFps} fps · ${s.dropped} dropped${s.late ? ` · ${s.late} late` : ''}`;
  } finally {
    playing = null;
    playBtn.textContent = 'Play';
  }
});

function showExportProgress(p: ExportProgress): void {
  $<HTMLProgressElement>('#export-progress').value = p.pct;
  const eta = p.etaMs === null ? '' : ` · ETA ${(p.etaMs / 1000).toFixed(1)}s`;
  $<HTMLDivElement>('#export-status').textContent = `${p.encodedFrames}/${p.totalFrames} frames${eta}${p.retries ? ` · ${p.retries} retried` : ''}`;
}

$<HTMLButtonElement>('#export').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget as HTMLButtonElement;
  if (!timeline) return;
  btn.disabled = true;
  try {
    const r = await exportCurrent({
      width: timeline.width,
      height: timeline.height,
      bitrate: 12e6,
      gop: 60,
      parallelism: Number($<HTMLSelectElement>('#parallel').value),
      powerPreference,
    });
    $<HTMLDivElement>('#export-status').innerHTML =
      `${(r.ms / 1000).toFixed(1)}s · ${r.realtimeFactor}x realtime · <a href="${r.url}" download="export.mp4">download</a>`;
  } catch (e) {
    $<HTMLDivElement>('#export-status').textContent = `Export failed: ${(e as Error).message}`;
  } finally {
    btn.disabled = false;
  }
});

$<HTMLButtonElement>('#build-proxies').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = 'Building…';
  try {
    const reports = await api.buildProxies({ assetIds: [...media.keys()], options: { height: 540, gop: 10, bitrate: 4e6 }, concurrency: 2 });
    btn.textContent = `Proxies ready (${reports.length})`;
    $<HTMLInputElement>('#proxies').disabled = false;
  } catch (e) {
    btn.textContent = 'Proxy build failed';
    console.error(e);
  }
});

$<HTMLInputElement>('#proxies').addEventListener('change', async (ev) => {
  await api.setOptions({ useProxies: (ev.currentTarget as HTMLInputElement).checked });
  if (timeline) await api.seek(currentFrame);
});

function enableEditing(): void {
  for (const id of ['#play', '#export', '#build-proxies']) $<HTMLButtonElement>(id).disabled = false;
  $<HTMLDivElement>('#drop').classList.add('hidden');
}

function refs(): MediaRef[] {
  return [...media.values()].flatMap((m) => (m.info ? [{ id: m.info.id, frames: m.info.frameCount, fps: m.info.fps }] : []));
}

function presetButtons(): void {
  const list = refs();
  const box = $<HTMLDivElement>('#presets');
  box.innerHTML = '';
  if (list.length === 0) {
    box.innerHTML = '<span class="muted">No media. Run <code>npm run media</code> or drop files.</span>';
    return;
  }
  const fps = list[0].fps;
  const shape = { fps, width: 1920, height: 1080 };
  const minFrames = Math.min(...list.map((m) => m.frames));
  const presets: [string, () => Timeline][] = [
    ['Single clip', () => singleClip(list[0], shape)],
    ['4-up grid', () => gridTimeline(list, 4, shape, minFrames - 60)],
    ['16-up grid', () => gridTimeline(list, 16, shape, minFrames - 60)],
    ['Cut-heavy', () => cutHeavyTimeline(list, shape, { tracks: 4, durationFrames: Math.round(fps * 60), minLen: 15, maxLen: 60, seed: 7 })],
  ];
  for (const [label, build] of presets) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = label;
    b.onclick = async () => {
      await api.pause();
      await setTimeline(build());
      await api.seek(0);
      for (const other of box.querySelectorAll('.btn')) other.classList.toggle('active', other === b);
      enableEditing();
    };
    box.appendChild(b);
  }
}

const viewer = $<HTMLDivElement>('#viewer');
viewer.addEventListener('dragover', (ev) => {
  ev.preventDefault();
  viewer.classList.add('dragging');
});
viewer.addEventListener('dragleave', () => viewer.classList.remove('dragging'));
viewer.addEventListener('drop', async (ev) => {
  ev.preventDefault();
  viewer.classList.remove('dragging');
  const files = [...(ev.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(f.name));
  if (!files.length) return;
  const base = media.size;
  const infos = await registerMedia(files.map((f, i) => ({ id: `file${base + i}`, blob: f, name: f.name, sourceId: null })));
  const list = infos.map((i) => ({ id: i.id, frames: i.frameCount, fps: i.fps }));
  const longest = Math.max(...list.map((m) => m.frames));
  await setTimeline(gridTimeline(list, list.length, { fps: list[0].fps, width: 1920, height: 1080 }, longest));
  await api.seek(0);
  enableEditing();
  presetButtons();
});

function renderChips(env: Awaited<typeof ready>): void {
  const box = $<HTMLDivElement>('#chips');
  const gpu = env.adapter.description || `${env.adapter.vendor} ${env.adapter.architecture}`.trim() || 'unknown GPU';
  const dec = env.codecs[0];
  const chips: [string, string][] = [
    [`GPU · ${gpu}${env.adapter.isFallbackAdapter ? ' (software)' : ''}`, env.adapter.isFallbackAdapter ? 'warn' : 'good'],
    [`H.264 decode · ${dec?.decodeHardware ? 'hardware' : 'software'}`, dec?.decodeHardware ? 'good' : 'warn'],
    [`encode · ${dec?.encodeHardware ? 'hardware' : 'software'}`, dec?.encodeHardware ? 'good' : 'warn'],
    [env.crossOriginIsolated ? 'isolated' : 'not isolated', env.crossOriginIsolated ? 'good' : 'warn'],
  ];
  box.innerHTML = '';
  for (const [text, cls] of chips) {
    const s = document.createElement('span');
    s.className = `chip ${cls}`;
    s.textContent = text;
    box.appendChild(s);
  }
}

function renderStats(s: EngineStats): void {
  const mb = (b: number) => `${(b / 1048576).toFixed(0)} MB`;
  const rows: [string, string][] = [
    ['Frame cache', `${mb(s.cache.bytes)} / ${mb(s.cache.budgetBytes)}`],
    ['GPU textures', mb(s.gpu.textureBytes)],
    ['Decoder lanes', String(s.provider.lanes)],
    ['Frames decoded', String(s.provider.totals.outputs)],
    ['Decoder restarts', String(s.provider.totals.restarts)],
    ['Open VideoFrames', String(s.provider.liveFrames)],
    ['GPU errors', String(s.gpu.validationErrors)],
  ];
  $<HTMLDListElement>('#stats').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

async function boot(): Promise<void> {
  const env = await ready;
  renderChips(env);
  setInterval(() => void api.stats().then(renderStats).catch(() => {}), 1000);
  new ResizeObserver(drawTimeline).observe(tlCanvas);
  if (params.has('harness')) return; // the stress harness drives everything itself
  try {
    const res = await fetch('/__store/media/manifest.json');
    if (res.ok) {
      const manifest = (await res.json()) as { files: { id: string; file: string; sourceId: number }[] };
      await loadMedia(manifest.files.filter((f) => !f.id.includes('4k')).map((f) => ({ id: f.id, url: `/__store/media/${f.file}`, sourceId: f.sourceId })));
    }
  } catch (e) {
    console.warn('test media unavailable', e);
  }
  presetButtons();
}

void boot().catch((e) => {
  console.error(e);
  $<HTMLDivElement>('#drop').textContent = `Engine failed to start: ${(e as Error).message}`;
});
