/**
 * Diagnostic: does the browser's VideoDecoder return every frame of each test source, and how
 * fast, alone and with several sessions in parallel? Not part of the stress suite.
 *   npx tsx stress/probe-decode.ts a,b,c,d
 */
import { build, preview } from 'vite';
import { launch, launchPlan } from './browser';
import { ensureMedia } from './media';
import { ROOT } from './tools';

const manifest = await ensureMedia(() => {});
await build({ root: ROOT, logLevel: 'warn' });
const server = await preview({ root: ROOT, logLevel: 'warn', preview: { host: '127.0.0.1', port: 4181, strictPort: false } });
const browser = await launch(launchPlan({ headed: false, gpu: 'hardware' }));
const page = await (await browser.newContext()).newPage();
await page.goto(`${server.resolvedUrls?.local[0]}?harness&gpu=low-power`);
await page.waitForFunction(() => window.nle !== undefined);
await page.evaluate(() => window.nle.ready);
const ids = (process.argv[2] ?? 'a,c').split(',');
const list = manifest.files.filter((f) => ids.includes(f.id)).map((f) => ({ id: f.id, url: `/__store/media/${f.file}`, sourceId: f.sourceId }));
await page.evaluate((l) => window.nle.loadMedia(l), list);

const one = (id: string, hardware: boolean, lowLatency: boolean) =>
  page.evaluate((p) => window.nle.debugDecode(p), { assetId: id, from: 0, to: 299, queue: 12, hardware, flushAtEnd: true, lowLatency }) as Promise<{
    outputs: number;
    missingCount: number;
    ms: number;
  }>;

for (const f of list) {
  for (const [hardware, lowLatency] of [[true, true], [false, true], [false, false]] as [boolean, boolean][]) {
    const r = await one(f.id, hardware, lowLatency);
    console.log(`${f.id} hardware=${hardware} optimizeForLatency=${lowLatency}: ${r.outputs} frames, ${r.missingCount} missing, ${r.ms} ms (${Math.round((r.outputs / r.ms) * 1000)} fps)`);
  }
}
for (const hardware of [true, false]) {
  for (const copies of [1, 2, 4]) {
    const sessions = list.flatMap((f) => Array.from({ length: copies }, () => f.id));
    const t0 = Date.now();
    const rs = await Promise.all(sessions.map((id) => one(id, hardware, hardware)));
    const ms = Date.now() - t0;
    const frames = rs.reduce((a, r) => a + r.outputs, 0);
    console.log(`${sessions.length} sessions in parallel, hardware=${hardware}: ${frames} frames in ${ms} ms = ${Math.round((frames / ms) * 1000)} fps aggregate`);
  }
}
await browser.close();
await server.close();
