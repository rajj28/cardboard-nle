import { Engine } from './engine';
import type { EngineApi, RpcRequest } from './protocol';
import { errorInfo } from './util';

let engine: Engine | null = null;

const post = (msg: unknown) => self.postMessage(msg);
const emit = (event: string, data: unknown) => post({ event, data });

function need(): Engine {
  if (!engine) throw new Error('engine not initialized');
  return engine;
}

const api: EngineApi = {
  async init(canvas, init) {
    engine?.dispose();
    engine = await Engine.create(canvas, init, emit);
    return engine.env();
  },
  async loadAssets(list) {
    return need().loadAssets(list);
  },
  async assets() {
    return need().assetInfos();
  },
  async setTimeline(t) {
    need().setTimeline(t);
  },
  async setOptions(o) {
    need().setOptions(o);
  },
  async seek(frame, verify) {
    return need().seek(frame, verify);
  },
  async scrubTo(frame) {
    return need().scrubTo(frame);
  },
  async play(o) {
    return need().play(o);
  },
  async pause() {
    need().stop();
  },
  async benchSeek(p) {
    return need().benchSeek(p);
  },
  async benchScrub(p) {
    return need().benchScrub(p);
  },
  async buildProxies(p) {
    return need().buildProxies(p);
  },
  async stats() {
    return need().stats();
  },
  async laneStats() {
    return need().laneStats();
  },
  async clearCache() {
    need().clearCache();
  },
  async releaseResources() {
    need().releaseResources();
  },
  async debugDecode(p) {
    return need().debugDecode(p);
  },
  async simulateGpuLoss() {
    return need().simulateGpuLoss();
  },
  async dispose() {
    engine?.dispose();
    engine = null;
  },
};

self.onmessage = async (ev: MessageEvent<RpcRequest>) => {
  const { id, method, args } = ev.data;
  try {
    const fn = api[method] as (...a: unknown[]) => Promise<unknown>;
    if (typeof fn !== 'function') throw new Error(`unknown engine method ${String(method)}`);
    post({ id, ok: true, value: await fn(...args) });
  } catch (e) {
    post({ id, ok: false, error: errorInfo(e) });
  }
};

self.addEventListener('unhandledrejection', (ev) => {
  console.error('[engine worker] unhandled rejection:', errorInfo(ev.reason));
});

// Worker console output is not visible to automation; mirror warnings and errors to the page.
for (const level of ['warn', 'error'] as const) {
  const original = console[level].bind(console);
  console[level] = (...a: unknown[]) => {
    original(...a);
    emit('log', { level, text: a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') });
  };
}
