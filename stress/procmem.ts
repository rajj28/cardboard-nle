import { run } from './tools';

export interface MemSample {
  t: number;
  /** Private (committed) bytes of the browser process tree. */
  privateBytes: number;
  workingSetBytes: number;
  /** Dedicated GPU memory: per process on Windows (0 on integrated GPUs), whole-GPU used memory on Linux (nvidia-smi). */
  gpuBytes: number | null;
  processes: number;
}

interface Proc {
  pid: number;
  ppid: number;
  privateBytes: number;
  workingSetBytes: number;
}

async function listWindows(): Promise<{ procs: Proc[]; gpuByPid: Map<number, number> }> {
  const script = [
    '$p = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,PrivatePageCount,WorkingSetSize',
    '$g = @()',
    // Dedicated (VRAM) usage only: "Shared Usage" counts mappings per process and over-reports.
    "try { $g = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' -ErrorAction Stop).CounterSamples | Select-Object InstanceName,CookedValue } catch {}",
    '@{ p = $p; g = $g } | ConvertTo-Json -Compress -Depth 3',
  ].join('; ');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 20_000 });
  if (r.code !== 0) throw new Error(r.stderr);
  const j = JSON.parse(r.stdout) as {
    p: { ProcessId: number; ParentProcessId: number; PrivatePageCount: number; WorkingSetSize: number }[];
    g: { InstanceName: string; CookedValue: number }[] | { InstanceName: string; CookedValue: number } | null;
  };
  const gpuByPid = new Map<number, number>();
  const g = Array.isArray(j.g) ? j.g : j.g ? [j.g] : [];
  for (const s of g) {
    const m = /pid_(\d+)_/.exec(s.InstanceName);
    if (m) gpuByPid.set(Number(m[1]), (gpuByPid.get(Number(m[1])) ?? 0) + s.CookedValue);
  }
  return {
    procs: j.p.map((x) => ({ pid: x.ProcessId, ppid: x.ParentProcessId, privateBytes: x.PrivatePageCount, workingSetBytes: x.WorkingSetSize })),
    gpuByPid,
  };
}

async function listLinux(): Promise<{ procs: Proc[]; gpuTotal: number | null }> {
  const r = await run('ps', ['-eo', 'pid=,ppid=,rss=']);
  const procs = r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((a) => a.length === 3 && a.every((x) => Number.isFinite(x)))
    .map(([pid, ppid, rssKb]) => ({ pid, ppid, privateBytes: rssKb * 1024, workingSetBytes: rssKb * 1024 }));
  let gpuTotal: number | null = null;
  try {
    const g = await run('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { timeoutMs: 10_000 });
    if (g.code === 0) gpuTotal = g.stdout.split('\n').filter(Boolean).reduce((a, l) => a + Number(l.trim()) * 1048576, 0);
  } catch {
    /* no NVIDIA tools */
  }
  return { procs, gpuTotal };
}

function tree(procs: Proc[], root: number): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) {
    const list = kids.get(p.ppid);
    if (list) list.push(p);
    else kids.set(p.ppid, [p]);
  }
  const out: Proc[] = [];
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const self = procs.find((p) => p.pid === pid);
    if (self) out.push(self);
    for (const k of kids.get(pid) ?? []) stack.push(k.pid);
  }
  return out;
}

/** PIDs of this process's direct children, from the OS process table (no browser protocol involved). */
export async function childPids(): Promise<number[]> {
  const me = process.pid;
  if (process.platform === 'win32') {
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${me}").ProcessId`], { timeoutMs: 20_000 });
    return r.stdout.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0);
  }
  const r = await run('ps', ['-eo', 'pid=,ppid='], { timeoutMs: 10_000 });
  return r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => ppid === me && Number.isInteger(pid))
    .map(([pid]) => pid);
}

export async function sampleTree(rootPid: number): Promise<MemSample> {
  const t = Date.now();
  if (process.platform === 'win32') {
    const { procs, gpuByPid } = await listWindows();
    const mine = tree(procs, rootPid);
    const gpu = gpuByPid.size ? mine.reduce((a, p) => a + (gpuByPid.get(p.pid) ?? 0), 0) : null;
    return {
      t,
      privateBytes: mine.reduce((a, p) => a + p.privateBytes, 0),
      workingSetBytes: mine.reduce((a, p) => a + p.workingSetBytes, 0),
      gpuBytes: gpu,
      processes: mine.length,
    };
  }
  const { procs, gpuTotal } = await listLinux();
  const mine = tree(procs, rootPid);
  return {
    t,
    privateBytes: mine.reduce((a, p) => a + p.privateBytes, 0),
    workingSetBytes: mine.reduce((a, p) => a + p.workingSetBytes, 0),
    gpuBytes: gpuTotal,
    processes: mine.length,
  };
}

/** Samples the browser's process tree in the background until stopped. */
export class MemorySampler {
  readonly samples: MemSample[] = [];
  private stopped = false;
  private loop: Promise<void> | null = null;
  errors = 0;

  constructor(
    private readonly rootPid: number,
    private readonly intervalMs = 2500,
  ) {}

  start(): void {
    this.loop = (async () => {
      while (!this.stopped) {
        try {
          this.samples.push(await sampleTree(this.rootPid));
        } catch {
          this.errors++;
        }
        const until = Date.now() + this.intervalMs;
        while (!this.stopped && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }

  between(t0: number, t1: number): MemSample[] {
    return this.samples.filter((s) => s.t >= t0 && s.t <= t1);
  }
}
