/**
 * Diagnostic: run one playback configuration under different engine options and print the
 * timing breakdown. Not part of the stress suite.
 *   npx tsx stress/probe.ts --tracks 16 --proxies
 */
import { build, preview } from 'vite';
import { launch, launchPlan } from './browser';
import { ensureMedia, HD_IDS } from './media';
import { gridTimeline } from '../src/engine/presets';
import { ROOT } from './tools';

const argv = process.argv.slice(2);
const tracks = Number(argv[argv.indexOf('--tracks') + 1] || 16);
const proxies = argv.includes('--proxies');

const manifest = await ensureMedia(() => {});
await build({ root: ROOT, logLevel: 'warn' });
const server = await preview({ root: ROOT, logLevel: 'warn', preview: { host: '127.0.0.1', port: 4180, strictPort: false } });
const browser = await launch(launchPlan({ headed: false, gpu: 'hardware' }));
const page = await (await browser.newContext()).newPage();
page.on('console', (m) => m.type() === 'error' && console.log('  [page]', m.text().slice(0, 200)));
await page.goto(`${server.resolvedUrls?.local[0]}?harness&w=1280&h=720&cache=512&gpu=low-power`);
await page.waitForFunction(() => window.nle !== undefined);
await page.evaluate(() => window.nle.ready);
const list = manifest.files.map((f) => ({ id: f.id, url: `/__store/media/${f.file}`, sourceId: f.sourceId }));
const assets = await page.evaluate((l) => window.nle.loadMedia(l), list);
if (proxies) {
  await page.evaluate((ids) => window.nle.buildProxies({ assetIds: ids, options: { height: 540, gop: 10, bitrate: 4e6 }, concurrency: 2 }), HD_IDS);
}
const media = assets.filter((a) => HD_IDS.includes(a.id)).map((a) => ({ id: a.id, frames: a.frameCount, fps: a.fps }));
const t = gridTimeline(media, tracks, { fps: 30, width: 1920, height: 1080 }, 300);
for (const clock of ['raf', 'frame'] as const) {
  await page.evaluate((o) => window.nle.setOptions(o), { useProxies: proxies, clock });
  await page.evaluate((tl) => window.nle.setTimeline(tl), t);
  await page.evaluate(() => window.nle.clearCache());
  const s = await page.evaluate(() => window.nle.play({ from: 0, durationMs: 4000, verifyEvery: 0 }));
  console.log(
    `${clock.padEnd(5)} tracks=${tracks} proxies=${proxies}: fps=${s.effectiveFps} dropped=${s.dropped}/${s.expectedFrames} notReady=${s.notReadyTicks} ` +
      `ticks=${s.ticks} tickGap p50/p95/max=${s.tickMs.p50}/${s.tickMs.p95}/${s.tickMs.max} loopLag p50/p95/max=${s.loopLagMs.p50}/${s.loopLagMs.p95}/${s.loopLagMs.max} ` +
      `decoded=${s.decode.decodedFps} feed=${s.decode.feedPct}% out=${s.decode.outputPct}% tick=${s.tickWorkPct}%`,
  );
}
await browser.close();
await server.close();
