# Cardboard NLE engine: high-performance editing in the browser

A prototype for hard problem 01, "High performance NLE in the browser", plus an end-to-end stress test that measures it.

![Editor during a 4-track stress run](docs/editor.png)

The engine decodes with WebCodecs, composites with WebGPU and exports in parallel workers, with no server.
Every frame of the test media carries a barcode. The stress test reads pixels back and checks that the frame on screen, or in the exported file, is exactly the one the timeline asks for.

## Results

Full run on this laptop: Intel UHD integrated GPU (the RTX 4050 was not used), i5-13500HX, Windows 11, Chrome 158. Report: `stress/results/2026-11-22T06-49-36/report.md`.

**Correctness:** all 92 correctness checks pass. The test media is verified first: ffmpeg reads back all 7,500 source frames. Then 12,522 frames produced by the engine were checked against pixels, with zero wrong. They cover seek targets, scrub updates, sampled playback frames, and every layer of every exported frame (decoded by ffmpeg, not by the engine).

**Performance:** 30 of 32 targets met. "Missed" frames are dropped frames plus frames shown late because decoding was behind.

| Area | Result | Target |
| --- | --- | --- |
| Cold seek p95, 1080p, 1 s closed GOP with B-frames | 39 ms | 250 ms |
| Cold seek p95, 1080p, 4 s open GOP | 153 ms | 250 ms |
| Cold seek p95, 4K | 253 ms | 400 ms |
| Cold seek p95 on 540p proxies (built in the browser) | 18 to 23 ms | 60 ms |
| Cached seek p95 / step forward one frame p95 | 5.0 to 5.5 ms / 4.9 to 8.0 ms | 16.7 / 33 ms |
| Scrub drag at 2x speed on proxies, ticks showing the exact target frame | 99.6% | 80% |
| Playback of 1 to 8 simultaneous 1080p tracks, originals and proxies | 0 missed frames in 240 | 1% |
| Playback of 16 tracks | proxies 68% missed, originals 95% missed | 1% (**missed**) |
| Dense edit: 720 clips, 185 cuts in 30 s, proxies | 1.9% missed | 2% |
| Export, 4 layers at 1080p, 600 frames | 1.88x realtime with 1 worker | 2x (**missed**) |
| Export with one worker crashed and one hung on purpose | both detected and retried; output exact | exact |
| GPU device loss during playback | recovered in 0.5 s; playback kept running | 1 s |
| Soak: playback, seek storms and scrubs for 98 s | memory +42 MB; 0 leaked VideoFrames; 0 GPU errors | under 300 MB |

The two misses are real limits on this integrated GPU:
- **16 tracks:** 16 tracks need 480 decoded frames per second, and the decoders delivered 485 to 501, yet frames arrived after their display time. Across seven runs, 16 proxy tracks missed between 0% and 68% of frames, and 16 original tracks between 38% and 95%. This case sits at the edge of this hardware; the bottleneck is not profiled yet.
- **Export:** 88% of segment time is spent waiting for the hardware encoder. On its own that encoder runs at 128 to 165 fps on 1080p (`stress/probe-encode.ts`), against 57 fps during the export. So it slows down when decoding and compositing share the GPU; not profiled further.

## Run it

Requirements: Node.js 22 or later, Google Chrome (Chromium builds cannot decode H.264), and ffmpeg on `PATH`.

```
npm install
npm run media                    # render the barcoded test media into stress/.store (about 1 minute)
npm run dev                      # editor at http://127.0.0.1:5173
npm run stress -- --quick        # every scenario, short durations (about 5 minutes)
npm run stress                   # full suite (about 9 minutes)
```

Stress options:

| Option | Effect |
| --- | --- |
| `--only seek,export` / `--skip soak` | Select scenarios by id |
| `--strict` | Fail the run on missed performance targets, not only on correctness |
| `--power high-performance` | Use the discrete GPU on a hybrid laptop (default `low-power` picks the integrated one) |
| `--gpu swiftshader` | Software WebGPU |
| `--headed`, `--channel msedge`, `--chrome <path>` | Browser selection |

Each run writes `stress/results/<timestamp>/` with `report.md`, `report.json`, the browser console log and a screenshot of the editor.

### On a free cloud GPU (Google Colab or Kaggle)

`cloud/cardboard-nle-stress.ipynb` is self-contained: the project is embedded in it.

1. Colab: open colab.research.google.com, then File > Upload notebook and pick the file. Then Runtime > Change runtime type > T4 GPU.
   Kaggle: Create > New Notebook, then File > Import Notebook. In Settings, set Accelerator to GPU T4 x2 and turn Internet on (this needs a phone-verified account).
2. Run all. Setup installs Chrome, a Vulkan loader matching the NVIDIA driver, ffmpeg and Node.js. The quick suite took 36 minutes in a 2-CPU rehearsal without a GPU, including rendering the test media. Expect less on a T4, where compositing moves off the CPU.
3. The report renders in the notebook, and a zip of the results downloads.

Two things to expect there:
- **Decode runs on the CPU.** Chrome on Linux does not use NVIDIA hardware video decoding, so WebCodecs decodes on the VM's 2 vCPUs (Colab) or 4 (Kaggle), while compositing runs on the T4. Decode-heavy targets will miss; correctness checks must still pass.
- **SwiftShader fallback.** If Chrome cannot get a WebGPU adapter on the GPU, the harness falls back to SwiftShader and says so at the top of the report.

After changing code, rebuild the notebook with `npm run cloud:notebook`. To rehearse it locally without a GPU, use `cloud/docker-dry-run.sh`, which runs the notebook's exact steps in Ubuntu 22.04. Limited to 2 CPUs like free Colab, that rehearsal passed all 83 correctness checks of the quick suite in 36 minutes, on SwiftShader after the automatic fallback. It met only 1 of 32 performance targets, as expected with WebGPU and video codecs all running on 2 CPUs. Report: `stress/docker-results/cpus2-final/2026-11-22T07-00-51/report.md`.

## How it works

All decoding, compositing and encoding runs in workers; the UI thread only draws the timeline.

- **Frame index** (`src/engine/asset.ts`). Mediabunny reads packet metadata only. The index maps presentation order to decode order and back, lists keyframes, and measures B-frame reorder depth.
- **Decoder lanes** (`decoder-lane.ts`). There is one WebCodecs decoder per playhead. To show frame N, a lane starts at the right keyframe and feeds packets in decode order. A cost model chooses between continuing the current run and restarting. Jumping to an IDR frame skips `reset()`. Lanes also learn three things at runtime: how many extra frames a decoder holds, keyframes the browser refuses as a starting point (it then backs off to an earlier one), and stalls.
- **Frame provider** (`frame-provider.ts`). It routes frame requests to lanes. The total number of lanes is capped because hardware decode sessions are scarce. During a scrub, the newest request wins. A request whose decoder makes no progress for 30 s fails with diagnostics instead of hanging; a slow decode that keeps producing frames is left alone.
- **GPU** (`gpu.ts`). Each decoded frame is converted once into an RGBA texture at display size, then its VideoFrame is closed immediately so hardware decoders never run out of output surfaces. The conversion uses zero-copy `importExternalTexture`. It falls back to `copyExternalImageToTexture`, then to a raw-plane upload with a YUV shader. Compositing applies position, size, opacity and rotation per layer.
- **Frame cache** (`frame-cache.ts`). GPU textures under a byte budget, in three queues. Frames a sequential reader has already shown are evicted first, then side-effect frames from seeks, then requested frames. Without this split, playback and export evicted their own lookahead.
- **Engine** (`engine.ts`). Covers seek, scrub and playback against the wall clock. The clock never waits for decoding. A frame that is not ready on time is shown late if it is at most 5 frames behind, otherwise dropped, and the report counts both as missed. Clips that start soon get their decoder warmed up ahead of the cut. GPU device loss is recovered automatically. The barcode checks also live here.
- **Proxies** (`proxy.ts`). 540p H.264 with a 10-frame GOP, transcoded in the browser with the same frame timestamps as the original.
- **Export** (`export.ts`, `export.worker.ts`). The timeline is split into GOP-aligned segments, and a pool of workers renders and encodes them. A crashed worker is detected from its error report, a hung one by a watchdog whose limit adapts to the worker's own pace, and either way the segment is retried. Progress counts only encoded frames, so work lost to a failure is subtracted. The packets are stitched into one MP4.

## What the stress test checks

`stress/media.ts` renders nine sources with ffmpeg and libx264. They cover closed and open GOPs, GOP lengths from 15 to 120 frames, 0 to 3 B-frames, and 4K. Each frame has a 24-cell barcode encoding its frame index, source id and a checksum.

The scenarios, in order:
- Media self-check.
- Capabilities.
- Seek accuracy and latency.
- Proxies.
- Scrubbing.
- Playback with 1 to 16 tracks.
- A dense edit.
- A soak with memory sampling of the browser's process tree.
- Serial and parallel export.
- Export with an injected crash and hang.
- GPU device loss.
- The editor UI, driven through its buttons.

Correctness checks fail the run. Performance targets are fixed in `stress/scenarios.ts` (`TARGETS`) and fail the run only with `--strict`.

## Findings

These came out of the measurements. The diagnostic scripts are `stress/probe*.ts`.

- **Worker `requestAnimationFrame` is throttled when the GPU process is busy.** At 16 proxy tracks, ticks driven by rAF arrived up to 326 ms apart, and playback ran at 8.5 fps. A timer aimed at each frame's display time gave 30 fps with 0 drops.
- **`optimizeForLatency` halves software H.264 decode.** It turns off FFmpeg's frame threading: 86 to 91 fps with it, 181 to 256 fps without it at 1080p. Hardware decode is unaffected, so only hardware decoders get the flag.
- **Hardware decode throughput is shared.** One session decodes 935 to 1,210 fps. Four, eight or sixteen sessions in parallel total 907 to 919 fps. Extra sessions add no decode capacity.
- **Many hardware decode sessions broke frame import.** With up to 32 concurrent decoder sessions, `importExternalTexture` began failing, about 2,500 "Invalid ExternalTexture" errors in one run. Capping lanes at 20 and closing idle ones after 3 s removed the errors in every later run.
- **An LRU cache works against a sequential reader.** Export decoded 3,414 packets for 1,200 layer-frames, because each shown frame became "most recent" and pushed out the lookahead. With the shown-frames queue it decoded 1,282, and export went from 1.64x to 2.58x realtime in the quick run.
- **Open-GOP seeks depend on the decoder.** On Linux, Chrome's software decoder refuses open-GOP recovery-point I-frames as a starting point, so seeks decode from the last IDR. On the 4 s open-GOP source, cold seek p95 was 3.85 s, against 0.29 s for a closed-GOP source. The Windows hardware decoder accepts those I-frames. Proxies fix it on both: 32 to 40 ms p95 on Linux, 18 to 23 ms on Windows.
- **Hardware decoders hold frames beyond the stream's reorder depth.** The 4K source needed 1 to 6 extra frames, depending on the run. If feeding stops at the declared reorder depth, the awaited frame never comes out. The stall detector notices, feeds more packets and learns the delay per source.
- **Parallel export was slower than serial here.** 1 worker reached 1.88x realtime, 2 workers 1.74x, 4 workers 1.37x. Each segment re-decodes from a keyframe (2,481 packets with 1 worker, 2,857 with 4), and all workers share one hardware encoder that runs at 128 to 165 fps at 1080p on its own. Parallelism needs more encode capacity, for example software encoders on many cores, before it helps.
- **Headless Linux needs probes and fallbacks.** In a container, a WebGPU canvas present, or turning a canvas into a VideoFrame, fails. The failed attempt resets the page's GPU channel and every device on the page is lost, other workers included. The engine probes once and then renders offscreen; export uses CPU readback. Chrome's Vulkan path on a software Vulkan driver hangs engine start instead of failing, so the harness times out and falls back to SwiftShader.

## Limitations

- Video only: no audio track and no A/V sync.
- Tested only with H.264 in MP4.
- No effects beyond position, size, opacity and rotation.
- Media is held in memory as Blobs, and proxies are built in the tab. Long or large files would need streaming input and server-side proxies.
- 16 simultaneous 1080p tracks do not play in realtime on this integrated GPU.
- The upload fallback path assumes BT.709/BT.601 YUV and does no color management.
- The cloud notebook was rehearsed in a local Ubuntu container without a GPU. It has not been run on a T4 yet, because that needs a Colab or Kaggle account.

## Layout

```
src/main.ts            editor UI and the window.nle API the harness drives
src/engine/            engine (see "How it works")
stress/run.ts          harness entry: media, build, browser, scenarios, report
stress/scenarios.ts    scenarios, targets, checks
stress/media.ts        barcoded test media (ffmpeg)
stress/verify-export.ts  independent export check (ffmpeg decode + barcode read)
stress/probe*.ts       one-off diagnostics behind the findings
cloud/                 Colab/Kaggle notebook builder, Linux GPU setup, Docker dry run
```
