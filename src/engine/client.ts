import type { EngineApi, EngineMethod, RpcEvent, RpcResponse } from './protocol';

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

/** Main-thread handle to the engine worker. The UI thread never decodes or composites. */
export class EngineClient {
  private readonly worker: Worker;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();

  constructor() {
    this.worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module', name: 'nle-engine' });
    this.worker.onmessage = (ev: MessageEvent<RpcResponse | RpcEvent>) => {
      const m = ev.data;
      if ('event' in m) {
        for (const fn of this.listeners.get(m.event) ?? []) fn(m.data);
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) {
        p.resolve(m.value);
      } else {
        const err = new Error(m.error.message);
        err.name = m.error.name;
        if (m.error.stack) err.stack = m.error.stack;
        p.reject(err);
      }
    };
    this.worker.onerror = (ev) => {
      const err = new Error(`engine worker error: ${ev.message}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  call<M extends EngineMethod>(method: M, args: Parameters<EngineApi[M]>, transfer: Transferable[] = []): ReturnType<EngineApi[M]> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, method, args }, transfer);
    }) as ReturnType<EngineApi[M]>;
  }

  on(event: string, fn: (data: unknown) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }
}
