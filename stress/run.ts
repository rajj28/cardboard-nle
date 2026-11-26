/**
 * End-to-end stress test: real browser, real GPU, real codecs, real files.
 *
 *   npm run stress                 full run (~10 min)
 *   npm run stress -- --quick      shorter runs of every scenario
 *   options: --only a,b  --skip a,b  --headed  --strict  --gpu swiftshader
 *            --power low-power|high-performance  --channel msedge  --chrome <path>
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { launch, launchPlan, type GpuMode, type LaunchPlan } from './browser';
import { ensureMedia } from './media';
import { MemorySampler, childPids } from './procmem';
import { hostInfo, verdict, writeReport } from './report';
import { SCENARIOS, nle, type Ctx, type ScenarioResult } from './scenarios';
import { ROOT, fmtMB } from './tools';

interface Args {
  quick: boolean;
  headed: boolean;
  strict: boolean;
  gpu: GpuMode;
  power: string;
  channel?: string;
  chrome?: string;
  only?: string[];
  skip: string[];
  timeoutMin: number;
}

function parseArgs(argv: string[]): Args {
  // low-power: on hybrid laptops this selects the integrated GPU (the discrete one is not used);
  // on single-GPU cloud machines it selects the only adapter.
  const a: Args = { quick: false, headed: false, strict: false, gpu: 'hardware', power: 'low-power', skip: [], timeoutMin: 12 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${k} needs a value`);
      return v;
    };
    if (k === '--quick') a.quick = true;
    else if (k === '--headed') a.headed = true;
    else if (k === '--strict') a.strict = true;
    else if (k === '--gpu') a.gpu = val() as GpuMode;
    else if (k === '--power') a.power = val();
    else if (k === '--channel') a.channel = val();
    else if (k === '--chrome') a.chrome = val();
    else if (k === '--only') a.only = val().split(',');
    else if (k === '--skip') a.skip = val().split(',');
    else if (k === '--timeout-min') a.timeoutMin = Number(val());
    else throw new Error(`unknown option ${k}`);
  }
  return a;
}

async function browserPid(browser: Browser): Promise<number | null> {
  try {
    const cdp = await browser.newBrowserCDPSession();
    const info = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
    await cdp.detach();
    return info.processInfo.find((p) => p.type === 'browser')?.id ?? null;
  } catch {
    return null;
  }
}

async function openPage(browser: Browser, url: string, consoleLog: fs.WriteStream): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  page.on('console', (m) => {
    consoleLog.write(`[${new Date().toISOString()}] [${m.type()}] ${m.text()}\n`);
    if (m.type() === 'error') console.log(`    [page error] ${m.text().slice(0, 400)}`);
  });
  page.on('pageerror', (e) => {
    consoleLog.write(`[pageerror] ${e.stack ?? e.message}\n`);
    console.log(`    [pageerror] ${e.message.slice(0, 400)}`);
  });
  page.on('crash', () => console.log('    [page crashed]'));
  await page.goto(url);
  await page.waitForFunction(() => window.nle !== undefined, undefined, { timeout: 60_000 });
  // Engine start includes the WebGPU adapter/device requests and a first present; on a broken GPU
  // stack these can hang rather than fail (seen: Chrome's Vulkan path on lavapipe blocks the GPU
  // channel), which must still end in an error and a fallback. A healthy start takes a few seconds.
  await withTimeout(page.evaluate(() => window.nle.ready), 60_000, 'engine start');
  return page;
}

/**
 * Launch a browser and open the harness page. Every step is bounded: with a wedged GPU process
 * even opening a page can hang. On failure the browser is killed by PID, because close() can hang
 * on the same wedged process and a leftover Chrome would eat the CPU the rest of the run needs.
 */
async function startBrowser(plan: LaunchPlan, url: string, consoleLog: fs.WriteStream): Promise<{ browser: Browser; page: Page; pid: number | null }> {
  const before = new Set(await childPids().catch(() => [] as number[]));
  const browser = await launch(plan);
  const spawned = (await childPids().catch(() => [] as number[])).filter((p) => !before.has(p));
  const pid = spawned.length === 1 ? spawned[0] : await withTimeout(browserPid(browser), 15_000, 'browser pid').catch(() => null);
  try {
    const page = await withTimeout(openPage(browser, url, consoleLog), 150_000, 'browser start');
    return { browser, page, pid };
  } catch (e) {
    if (pid) {
      // Playwright starts Chrome as a process-group leader on POSIX: take the GPU process with it.
      for (const target of process.platform === 'win32' ? [pid] : [-pid, pid]) {
        try {
          process.kill(target, 'SIGKILL');
          break;
        } catch {
          /* not a group, or already gone */
        }
      }
    }
    void browser.close().catch(() => {});
    throw e;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const started = new Date();
  const stamp = started.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(ROOT, 'stress', 'results', stamp);
  fs.mkdirSync(outDir, { recursive: true });
  const consoleLog = fs.createWriteStream(path.join(outDir, 'browser-console.log'));
  const log = (m: string) => console.log(m);

  log('[1/4] test media (ffmpeg)');
  const manifest = await ensureMedia((m) => log(m));

  log('[2/4] production build + preview server');
  await build({ root: ROOT, logLevel: 'warn' });
  const server: PreviewServer = await preview({ root: ROOT, logLevel: 'warn', preview: { host: '127.0.0.1', port: 4173, strictPort: false } });
  const base = server.resolvedUrls?.local[0];
  if (!base) throw new Error('preview server did not report a URL');
  const url = `${base}?harness&w=1280&h=720&cache=512&gpu=${encodeURIComponent(args.power)}`;

  log('[3/4] browser');
  let plan = launchPlan({ headed: args.headed, channel: args.channel, gpu: args.gpu, executablePath: args.chrome });
  log(`  ${plan.description}`);
  let session: { browser: Browser; page: Page; pid: number | null };
  let launchNote = '';
  try {
    session = await startBrowser(plan, url, consoleLog);
  } catch (e) {
    if (args.gpu !== 'hardware') throw e;
    // A full report on a software adapter, clearly labeled, beats no report. The env scenario
    // flags the fallback adapter, and the reason is recorded in the report header.
    const reason = (e as Error).message.split('\n')[0].slice(0, 300);
    log(`  hardware WebGPU unavailable: ${reason}`);
    log('  falling back to SwiftShader (software WebGPU): GPU-bound numbers are not representative');
    plan = launchPlan({ headed: args.headed, channel: args.channel, gpu: 'swiftshader', executablePath: args.chrome });
    session = await startBrowser(plan, url, consoleLog);
    launchNote = ` [hardware WebGPU failed: ${reason}]`;
  }
  const browser = session.browser;
  let page = session.page;
  const env = await page.evaluate(() => window.nle.ready);
  log(`  GPU: ${env.adapter.vendor} ${env.adapter.architecture} ${env.adapter.description}${env.adapter.isFallbackAdapter ? ' (fallback)' : ''}`);
  log(`  H.264: ${env.codecs.map((c) => `${c.label} decode ${c.decodeHardware ? 'HW' : 'SW'} encode ${c.encodeHardware ? 'HW' : 'SW'}`).join('; ')}`);
  if (!env.presentToCanvas) log('  WebGPU canvas presentation unavailable here: frames are rendered offscreen (verification unaffected)');

  const pid = session.pid;
  const sampler = pid ? new MemorySampler(pid) : null;
  sampler?.start();
  if (!pid) log('  (browser pid unavailable: OS memory sampling disabled)');

  const mediaList = manifest.files.map((f) => ({ id: f.id, url: `/__store/media/${f.file}`, sourceId: f.sourceId, name: f.file }));
  const ctx: Ctx = { page, quick: args.quick, manifest: manifest.files, assets: await nle(page, 'loadMedia', mediaList), sampler, log, outDir };

  log(`[4/4] scenarios${args.quick ? ' (quick)' : ''}`);
  const selected = SCENARIOS.filter((s) => (!args.only || args.only.includes(s.id)) && !args.skip.includes(s.id));
  const results: ScenarioResult[] = [];
  for (const s of selected) {
    const r: ScenarioResult = { id: s.id, title: s.title, ms: 0, checks: [], tables: [], notes: [], metrics: {} };
    log(`  - ${s.id}: ${s.title}`);
    const t0 = Date.now();
    // Each scenario gets its own context object: a scenario that timed out keeps running in the
    // background, and must keep talking to its own (closed) page, not to the next scenario's.
    const sctx: Ctx = { ...ctx };
    try {
      await withTimeout(s.run(sctx, r), args.timeoutMin * 60_000, s.id);
      ctx.assets = sctx.assets;
    } catch (e) {
      const err = e as Error;
      r.error = err.stack ?? err.message;
      r.checks.push({ name: 'scenario completed', kind: 'hard', pass: false, detail: err.message.slice(0, 300) });
      log(`    ERROR ${err.message.slice(0, 300)}`);
      // Start the next scenario from a clean page.
      await sctx.page.context().close().catch(() => {});
      page = await openPage(browser, url, consoleLog);
      ctx.page = page;
      ctx.assets = await nle(page, 'loadMedia', mediaList);
    }
    r.ms = Date.now() - t0;
    const mem = sampler?.between(t0, Date.now()) ?? [];
    if (mem.length) {
      r.peakMemory = {
        privateBytes: Math.max(...mem.map((m) => m.privateBytes)),
        gpuBytes: mem.some((m) => m.gpuBytes !== null) ? Math.max(...mem.map((m) => m.gpuBytes ?? 0)) : null,
      };
    }
    const failed = r.checks.filter((c) => !c.pass);
    log(`    ${(r.ms / 1000).toFixed(1)} s, ${r.checks.length - failed.length}/${r.checks.length} checks${r.peakMemory ? `, peak ${fmtMB(r.peakMemory.privateBytes)}` : ''}`);
    for (const c of failed) log(`    ${c.kind === 'hard' ? 'FAIL' : 'MISS'} ${c.name}: ${c.detail.slice(0, 200)}`);
    results.push(r);
  }

  await sampler?.stop();
  await browser.close();
  await server.close();

  writeReport(
    outDir,
    {
      startedAt: started.toISOString(),
      durationS: (Date.now() - started.getTime()) / 1000,
      quick: args.quick,
      launch: plan.description + launchNote,
      url,
      env,
      host: hostInfo(),
      memorySamples: sampler?.samples.length ?? 0,
    },
    results,
    args.strict,
  );
  const v = verdict(results, args.strict);
  log('');
  log(`${v.pass ? 'PASS' : 'FAIL'}: correctness ${v.hard.length - v.hardFail.length}/${v.hard.length}, performance targets ${v.perf.length - v.perfMiss.length}/${v.perf.length}`);
  log(`report: ${path.join(outDir, 'report.md')}`);
  return v.pass ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(2);
  },
);

// A stray rejection from one scenario must not kill the run (and lose every result so far).
process.on('unhandledRejection', (e) => {
  console.error('  [harness] unhandled rejection:', e instanceof Error ? e.message : e);
});
