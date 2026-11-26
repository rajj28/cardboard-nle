# Cardboard NLE engine: end-to-end stress test

**Result: PASS.** Correctness checks 83/83 passed. Performance targets 1/32 met.

|  |  |
| --- | --- |
| Started | 2026-11-22T07:00:51.287Z |
| Duration | 2186 s (quick mode) |
| Host | Linux 6.6.87.2-microsoft-standard-WSL2 (x64), 13th Gen Intel(R) Core(TM) i5-13500HX (20 threads), 8 GB RAM |
| Browser | Chrome at /usr/bin/google-chrome-stable (headless, Linux, SwiftShader) [hardware WebGPU failed: engine start timed out after 60 s]; Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 |
| GPU adapter | google / swiftshader /  (fallback adapter) |
| H.264 in WebCodecs | H.264 1080p30: decode SW, encode SW; H.264 2160p30: decode SW, encode SW |

## Failures and missed targets

| scenario | kind | check | detail |
| --- | --- | --- | --- |
| env | MISS | Hardware GPU (not a software fallback adapter) | SwiftShader / fallback adapter |
| seek | MISS | originals src-a.mp4: cold seek p95 <= 250 ms | 490.2 ms |
| seek | MISS | originals src-a.mp4: cached seek p95 <= 16.7 ms | 72.3 ms |
| seek | MISS | originals src-a.mp4: step forward p95 <= 33 ms | 183.9 ms |
| seek | MISS | originals src-b.mp4: cold seek p95 <= 250 ms | 4813.8 ms |
| seek | MISS | originals src-b.mp4: cached seek p95 <= 16.7 ms | 67.7 ms |
| seek | MISS | originals src-b.mp4: step forward p95 <= 33 ms | 288.0 ms |
| seek | MISS | originals src-c.mp4: cold seek p95 <= 250 ms | 502.3 ms |
| seek | MISS | originals src-c.mp4: cached seek p95 <= 16.7 ms | 73.0 ms |
| seek | MISS | originals src-c.mp4: step forward p95 <= 33 ms | 103.3 ms |
| seek | MISS | originals src-e4k.mp4: cold seek p95 <= 400 ms | 2304.5 ms |
| seek | MISS | originals src-e4k.mp4: cached seek p95 <= 16.7 ms | 76.9 ms |
| seek | MISS | originals src-e4k.mp4: step forward p95 <= 33 ms | 709.1 ms |
| proxy | MISS | proxies src-a.mp4: cold seek p95 <= 60 ms | 124.6 ms |
| proxy | MISS | proxies src-a.mp4: cached seek p95 <= 16.7 ms | 60.5 ms |
| proxy | MISS | proxies src-a.mp4: step forward p95 <= 33 ms | 83.3 ms |
| proxy | MISS | proxies src-b.mp4: cold seek p95 <= 60 ms | 101.8 ms |
| proxy | MISS | proxies src-b.mp4: cached seek p95 <= 16.7 ms | 61.0 ms |
| proxy | MISS | proxies src-b.mp4: step forward p95 <= 33 ms | 84.3 ms |
| proxy | MISS | proxies src-e4k.mp4: cold seek p95 <= 60 ms | 102.9 ms |
| proxy | MISS | proxies src-e4k.mp4: cached seek p95 <= 16.7 ms | 57.8 ms |
| proxy | MISS | proxies src-e4k.mp4: step forward p95 <= 33 ms | 93.6 ms |
| scrub | MISS | scrub a proxy drag (2x realtime): on target >= 80% of ticks | 0% |
| scrub | MISS | scrub a proxy fling (up to 25x): >= 30 updates/s | 10.2/s |
| scrub | MISS | scrub b proxy drag (2x realtime): on target >= 80% of ticks | 30.8% |
| scrub | MISS | scrub b proxy fling (up to 25x): >= 30 updates/s | 11.9/s |
| playback | MISS | originals: >= 4 tracks in realtime (<= 1% dropped or late) | 0 tracks |
| playback | MISS | proxies: >= 16 tracks in realtime (<= 1% dropped or late) | 0 tracks |
| cuts | MISS | proxies: <= 2% dropped or late | 97.67% |
| export | MISS | best export >= 2x realtime | 0.08x |
| gpu-loss | MISS | recovery <= 1000 ms | 2109.0 ms |

## Test media self-check (ffmpeg decodes every source frame, barcodes read back)

`media` took 85.9 s, peak browser memory 1414 MB.

**Sources**

| file | structure | size | frames | keyframes | frames checked | mismatches |
| --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 | 1 s closed GOP, B-frames (phone-like) | 1920x1080 | 900 | 30 | 900 | 0 |
| src-b.mp4 | 4 s open GOP, B-frames (screen-recording-like) | 1920x1080 | 900 | 8 | 900 | 0 |
| src-c.mp4 | 2 s GOP, no B-frames (realtime encoder) | 1920x1080 | 900 | 15 | 900 | 0 |
| src-d.mp4 | 1 s closed GOP, B-frames | 1920x1080 | 900 | 30 | 900 | 0 |
| src-f.mp4 | 2 s closed GOP, B-frames (camera-like) | 1920x1080 | 900 | 15 | 900 | 0 |
| src-g.mp4 | 3 s open GOP, B-frames | 1920x1080 | 900 | 10 | 900 | 0 |
| src-h.mp4 | 0.5 s GOP, no B-frames | 1920x1080 | 900 | 60 | 900 | 0 |
| src-i.mp4 | 1.5 s closed GOP, 3 B-frames | 1920x1080 | 900 | 20 | 900 | 0 |
| src-e4k.mp4 | 4K, 2 s GOP, B-frames (camera-like) | 3840x2160 | 300 | 5 | 300 | 0 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| src-a.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-b.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-c.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-d.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-f.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-g.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-h.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-i.mp4: barcode on every frame | hard | pass | 900/900 frames read back |
| src-e4k.mp4: barcode on every frame | hard | pass | 300/300 frames read back |

## Capabilities and media import

`env` took 0.0 s.

**Codec support**

| case | decode HW | decode SW | encode HW | encode SW |
| --- | --- | --- | --- | --- |
| H.264 1080p30 | false | true | false | true |
| H.264 2160p30 | false | true | false | true |

**Imported sources**

| file | codec | size | frames | keys | max GOP | reorder | decoder | index time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 | avc1.640028 | 1920x1080 | 900 | 30 | 30 | 1 | SW | 72.8 ms |
| src-b.mp4 | avc1.640028 | 1920x1080 | 900 | 8 | 120 | 2 | SW | 75.8 ms |
| src-c.mp4 | avc1.640028 | 1920x1080 | 900 | 15 | 60 | 0 | SW | 79.5 ms |
| src-d.mp4 | avc1.640028 | 1920x1080 | 900 | 30 | 30 | 1 | SW | 83.8 ms |
| src-f.mp4 | avc1.640028 | 1920x1080 | 900 | 15 | 60 | 1 | SW | 88.4 ms |
| src-g.mp4 | avc1.640028 | 1920x1080 | 900 | 10 | 90 | 1 | SW | 90.9 ms |
| src-h.mp4 | avc1.640028 | 1920x1080 | 900 | 60 | 15 | 0 | SW | 93.6 ms |
| src-i.mp4 | avc1.640028 | 1920x1080 | 900 | 20 | 45 | 2 | SW | 97.1 ms |
| src-e4k.mp4 | avc1.640033 | 3840x2160 | 300 | 5 | 60 | 1 | SW | 97.8 ms |

| check | kind | result | detail |
| --- | --- | --- | --- |
| WebGPU adapter available | hard | pass | google swiftshader |
| Hardware GPU (not a software fallback adapter) | perf | MISS | SwiftShader / fallback adapter |
| H.264 decode available (WebCodecs) | hard | pass | hardware=false software=true |
| H.264 encode available (WebCodecs) | hard | pass | hardware=false software=true |
| Cross-origin isolated (precise timers, memory API) | hard | pass | true |
| src-a.mp4: frame index matches ffprobe | hard | pass | 900 frames / 30 keys (ffprobe: 900 / 30) |
| src-a.mp4: B-frame reordering detected | hard | pass | reorder depth 1 |
| src-b.mp4: frame index matches ffprobe | hard | pass | 900 frames / 8 keys (ffprobe: 900 / 8) |
| src-b.mp4: B-frame reordering detected | hard | pass | reorder depth 2 |
| src-c.mp4: frame index matches ffprobe | hard | pass | 900 frames / 15 keys (ffprobe: 900 / 15) |
| src-d.mp4: frame index matches ffprobe | hard | pass | 900 frames / 30 keys (ffprobe: 900 / 30) |
| src-d.mp4: B-frame reordering detected | hard | pass | reorder depth 1 |
| src-f.mp4: frame index matches ffprobe | hard | pass | 900 frames / 15 keys (ffprobe: 900 / 15) |
| src-f.mp4: B-frame reordering detected | hard | pass | reorder depth 1 |
| src-g.mp4: frame index matches ffprobe | hard | pass | 900 frames / 10 keys (ffprobe: 900 / 10) |
| src-g.mp4: B-frame reordering detected | hard | pass | reorder depth 1 |
| src-h.mp4: frame index matches ffprobe | hard | pass | 900 frames / 60 keys (ffprobe: 900 / 60) |
| src-i.mp4: frame index matches ffprobe | hard | pass | 900 frames / 20 keys (ffprobe: 900 / 20) |
| src-i.mp4: B-frame reordering detected | hard | pass | reorder depth 2 |
| src-e4k.mp4: frame index matches ffprobe | hard | pass | 300 frames / 5 keys (ffprobe: 300 / 5) |
| src-e4k.mp4: B-frame reordering detected | hard | pass | reorder depth 1 |

## Frame-accurate random access on original media

`seek` took 519.8 s, peak browser memory 2563 MB.

**originals: latency p50 / p95 / p99 in ms, from request until the composite finished on the GPU. Cold = empty frame cache.**

| source | structure | cold seek | packets/seek | cached seek | step +1 | step -1 | cold submit p50 | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 | GOP 30, B=2 | 302.3 / 490.2 / 686.9 | 22.8 | 6.8 / 72.3 / 206.3 | 12.7 / 183.9 / 196.8 | 6.4 / 1299.6 / 3762.8 | 169.7 | 150/150 |
| src-b.mp4 | GOP 120 open, B=3 | 1990.5 / 4813.8 / 5683.4 | 307.8 | 6.3 / 67.7 / 305.1 | 64.3 / 288.0 / 304.7 | 6.1 / 681.2 / 6917.2 | 1839.3 | 150/150 |
| src-c.mp4 | GOP 60, B=0 | 382.0 / 502.3 / 589.3 | 31.7 | 6.0 / 73.0 / 104.4 | 11.2 / 103.3 / 201.5 | 6.2 / 300.2 / 4003.9 | 213.2 | 150/150 |
| src-e4k.mp4 | GOP 60, B=2 | 1683.4 / 2304.5 / 2598.2 | 45 | 6.1 / 76.9 / 85.3 | 6.2 / 709.1 / 718.7 | 6.4 / 1164.5 / 6377.4 | 1201.8 | 150/150 |

Decoder start points refused by the browser (non-IDR keys): 0. Learned decoder output delay beyond B-frame reordering: e4k=8 frames.

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals src-a.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| originals src-a.mp4: cold seek p95 <= 250 ms | perf | MISS | 490.2 ms |
| originals src-a.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 72.3 ms |
| originals src-a.mp4: step forward p95 <= 33 ms | perf | MISS | 183.9 ms |
| originals src-b.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| originals src-b.mp4: cold seek p95 <= 250 ms | perf | MISS | 4813.8 ms |
| originals src-b.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 67.7 ms |
| originals src-b.mp4: step forward p95 <= 33 ms | perf | MISS | 288.0 ms |
| originals src-c.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| originals src-c.mp4: cold seek p95 <= 250 ms | perf | MISS | 502.3 ms |
| originals src-c.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 73.0 ms |
| originals src-c.mp4: step forward p95 <= 33 ms | perf | MISS | 103.3 ms |
| originals src-e4k.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| originals src-e4k.mp4: cold seek p95 <= 400 ms | perf | MISS | 2304.5 ms |
| originals src-e4k.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 76.9 ms |
| originals src-e4k.mp4: step forward p95 <= 33 ms | perf | MISS | 709.1 ms |

## Client-side proxy transcode, then seeks on proxies

`proxy` took 188.3 s, peak browser memory 3438 MB.

**540p proxies, GOP 10 (wall time 134.5 s for 250 s of media)**

| source | proxy size | frames | MB | time | x realtime | encoder |
| --- | --- | --- | --- | --- | --- | --- |
| a | 960x540 | 900 | 14.9 | 28956.0 ms | 1.04 | avc1.64001f SW |
| b | 960x540 | 900 | 14.9 | 28970.0 ms | 1.04 | avc1.64001f SW |
| c | 960x540 | 900 | 14.9 | 29136.0 ms | 1.03 | avc1.64001f SW |
| d | 960x540 | 900 | 14.9 | 29149.0 ms | 1.03 | avc1.64001f SW |
| e4k | 960x540 | 300 | 4.8 | 18327.0 ms | 0.55 | avc1.64001f SW |
| f | 960x540 | 900 | 14.9 | 29121.0 ms | 1.03 | avc1.64001f SW |
| g | 960x540 | 900 | 14.8 | 29161.0 ms | 1.03 | avc1.64001f SW |
| h | 960x540 | 900 | 14.8 | 28959.0 ms | 1.04 | avc1.64001f SW |
| i | 960x540 | 900 | 15.0 | 29012.0 ms | 1.03 | avc1.64001f SW |

**proxies: latency p50 / p95 / p99 in ms, from request until the composite finished on the GPU. Cold = empty frame cache.**

| source | structure | cold seek | packets/seek | cached seek | step +1 | step -1 | cold submit p50 | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 (proxy) | GOP 30, B=2 | 96.4 / 124.6 / 182.1 | 7 | 6.2 / 60.5 / 67.8 | 7.7 / 83.3 / 96.4 | 6.4 / 689.0 / 771.6 | 12.0 | 150/150 |
| src-b.mp4 (proxy) | GOP 120 open, B=3 | 94.4 / 101.8 / 181.2 | 6.7 | 6.5 / 61.0 / 63.6 | 8.0 / 84.3 / 182.2 | 6.7 / 759.6 / 793.3 | 12.1 | 150/150 |
| src-e4k.mp4 (proxy) | GOP 60, B=2 | 94.0 / 102.9 / 489.3 | 6.9 | 6.2 / 57.8 / 58.2 | 6.7 / 93.6 / 100.6 | 6.6 / 748.5 / 784.7 | 8.5 | 150/150 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| proxies built and frame-aligned with originals | hard | pass | 9/9 (frame count and every timestamp checked) |
| proxies src-a.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| proxies src-a.mp4: cold seek p95 <= 60 ms | perf | MISS | 124.6 ms |
| proxies src-a.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 60.5 ms |
| proxies src-a.mp4: step forward p95 <= 33 ms | perf | MISS | 83.3 ms |
| proxies src-b.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| proxies src-b.mp4: cold seek p95 <= 60 ms | perf | MISS | 101.8 ms |
| proxies src-b.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 61.0 ms |
| proxies src-b.mp4: step forward p95 <= 33 ms | perf | MISS | 84.3 ms |
| proxies src-e4k.mp4: every seek shows the exact frame | hard | pass | 150 verified |
| proxies src-e4k.mp4: cold seek p95 <= 60 ms | perf | MISS | 102.9 ms |
| proxies src-e4k.mp4: cached seek p95 <= 16.7 ms | perf | MISS | 57.8 ms |
| proxies src-e4k.mp4: step forward p95 <= 33 ms | perf | MISS | 93.6 ms |

## Scrubbing: a new playhead target every 16.7 ms, latest wins

`scrub` took 167.2 s, peak browser memory 4833 MB.

**Scrub results**

| case | updates/s | on target | lag p50 / p95 (frames) | latency p50/p95/p99 | superseded | verified |
| --- | --- | --- | --- | --- | --- | --- |
| a drag (2x realtime) | 5.9 | 0% | 35 / 60 | 1367.0 / 4206.6 / 4405.4 | 190 | 13/13 |
| a fling (up to 25x) | 2.8 | 3.3% | 243 / 665 | 68.2 / 458.9 / 458.9 | 219 | 3/3 |
| b drag (2x realtime) | 6.2 | 0% | 157 / 239 | 20013.8 / 33518.4 / 34799.8 | 0 | 80/80 |
| b fling (up to 25x) | 1.5 | 7.5% | 196 / 373 | 866.9 / 4950.1 / 5503.6 | 57 | 15/15 |
| a proxy drag (2x realtime) | 4.1 | 0% | 10 / 18 | 38211.5 / 46117.3 / 46611.9 | 31 | 70/70 |
| a proxy fling (up to 25x) | 10.2 | 14.6% | 57 / 342 | 604.5 / 1117.6 / 1208.0 | 179 | 10/10 |
| b proxy drag (2x realtime) | 10.2 | 30.8% | 2 / 5 | 10599.8 / 18709.2 / 19476.5 | 0 | 80/80 |
| b proxy fling (up to 25x) | 11.9 | 20.4% | 28 / 129 | 502.1 / 820.1 / 873.4 | 170 | 20/20 |

Learned decoder output delay beyond B-frame reordering, per source: b~proxy=2 frames.

| check | kind | result | detail |
| --- | --- | --- | --- |
| scrub a drag (2x realtime): every displayed frame is the requested frame | hard | pass | 13 verified |
| scrub a fling (up to 25x): every displayed frame is the requested frame | hard | pass | 3 verified |
| scrub b drag (2x realtime): every displayed frame is the requested frame | hard | pass | 80 verified |
| scrub b fling (up to 25x): every displayed frame is the requested frame | hard | pass | 15 verified |
| scrub a proxy drag (2x realtime): every displayed frame is the requested frame | hard | pass | 70 verified |
| scrub a proxy drag (2x realtime): on target >= 80% of ticks | perf | MISS | 0% |
| scrub a proxy fling (up to 25x): every displayed frame is the requested frame | hard | pass | 10 verified |
| scrub a proxy fling (up to 25x): >= 30 updates/s | perf | MISS | 10.2/s |
| scrub b proxy drag (2x realtime): every displayed frame is the requested frame | hard | pass | 80 verified |
| scrub b proxy drag (2x realtime): on target >= 80% of ticks | perf | MISS | 30.8% |
| scrub b proxy fling (up to 25x): every displayed frame is the requested frame | hard | pass | 20 verified |
| scrub b proxy fling (up to 25x): >= 30 updates/s | perf | MISS | 11.9/s |

## Realtime multi-track playback (1080p30 sources, grid layout, 1280x720 preview)

`playback` took 59.8 s, peak browser memory 4483 MB.

**4 s per run. Missed = dropped or shown late (decode behind; at most 5 frames late). Worker time = share of wall time in decode() / output+ingest / playback ticks.**

| media | tracks | fps | dropped | late | missed % | max run | decoded fps | tick gap p95 | worker time | pre-roll | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| originals | 1 | 5.67 | 95/120 | 12 | 89.17% | 37 | 27 | 89 ms | 0.4% / 7.6% / 2.4% | 396 ms | 2/2 |
| originals | 4 | 0.75 | 117/120 | 1 | 98.33% | 113 | 97.2 | 99 ms | 5.6% / 14.3% / 4.9% | 1295 ms | 0/0 |
| originals | 16 | 0.5 | 118/120 | 1 | 99.17% | 114 | 314.9 | 296 ms | 45.2% / 37.7% / 0.4% | 9037 ms | 0/0 |
| proxies | 1 | 8.98 | 23/120 | 0 | 19.17% | 2 | 11.9 | 93 ms | 0.1% / 2.2% / 0.2% | 42 ms | 9/9 |
| proxies | 4 | 2.25 | 89/120 | 22 | 92.50% | 23 | 37.3 | 100 ms | 0.2% / 11.2% / 0.1% | 347 ms | 3/3 |
| proxies | 16 | 0.75 | 117/120 | 1 | 98.33% | 113 | 453.7 | 99 ms | 20.2% / 31.3% / 0.5% | 2003 ms | 0/0 |

Frame cache peak 513 MB of 512 MB budget; 53 decoder lanes created, 0 steals.

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals x1: sampled frames on screen are the right frames | hard | pass | 2 verified |
| originals x4: sampled frames on screen are the right frames | hard | pass | 0 verified |
| originals x16: sampled frames on screen are the right frames | hard | pass | 0 verified |
| proxies x1: sampled frames on screen are the right frames | hard | pass | 9 verified |
| proxies x4: sampled frames on screen are the right frames | hard | pass | 3 verified |
| proxies x16: sampled frames on screen are the right frames | hard | pass | 0 verified |
| originals: >= 4 tracks in realtime (<= 1% dropped or late) | perf | MISS | 0 tracks |
| proxies: >= 16 tracks in realtime (<= 1% dropped or late) | perf | MISS | 0 tracks |

## Dense edit: 4 tracks of back-to-back 10-30 frame clips from random in-points

`cuts` took 29.1 s, peak browser memory 4621 MB.

**720 clips on the timeline, first 10 s played**

| media | cuts played | fps | dropped | late | missed % | drops near cuts | max run | decoder restarts | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| originals | 61 | 0.39 | 296/300 | 0 | 98.67% | 203 | 294 | 71 | 0/0 |
| proxies | 61 | 0.92 | 285/300 | 8 | 97.67% | 195 | 124 | 65 | 1/1 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals: sampled frames are correct across cuts | hard | pass | 0 verified |
| proxies: sampled frames are correct across cuts | hard | pass | 1 verified |
| proxies: <= 2% dropped or late | perf | MISS | 97.67% |

## Soak: playback + seek storms + scrubs on 8 tracks, watching for leaks

`soak` took 115.5 s, peak browser memory 4699 MB.

**Engine state after each round**

| t (s) | cache MB | GPU textures MB | lanes | open VideoFrames | pinned |
| --- | --- | --- | --- | --- | --- |
| 86 | 255 | 351 | 8 | 0 | 8 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| no VideoFrame held after the workload settles | hard | pass | 0 open |
| only the displayed frame stays pinned | hard | pass | 8 pinned (<= 8) |
| frame cache stays within budget | hard | pass | peak 513 MB / budget 512 MB |
| GPU texture memory bounded (cache + pool) | hard | pass | 351 MB |
| no GPU validation errors | hard | pass | 0 |
| all verified frames correct during soak | hard | pass | 0 failures over 1 rounds |
| browser memory does not grow (> 300 MB = leak) | hard | pass | first third avg 4273 MB, last third avg 3898 MB (39 samples) |

## Export: 4-layer 1080p timeline, serial vs parallel segment workers, verified by ffmpeg

`export` took 296.4 s, peak browser memory 5835 MB.

**300 frames at 1920x1080, 16 Mbps. Segment time split: waiting for decode / compose / waiting for the encoder.**

| workers | segments | wall time | fps | x realtime | speedup | time split | encoder | MB | layer-frames verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | 125.71 s | 2.4 | 0.08x | 1.00x | 1% / 98% / 0% | avc1.640028 SW | 19.9 | 1200/1200 |
| 3 | 3 | 157.40 s | 1.9 | 0.06x | 0.80x | 14% / 85% / 0% | avc1.640028 SW | 20.0 | 1200/1200 |

p=1: decoders fed 1280 packets for 1200 layer-frames (1266 outputs, 4 restarts, 91 stall extensions, 0 timeouts); ingest 34758 ms.

p=3: decoders fed 1849 packets for 1200 layer-frames (1762 outputs, 15 restarts, 57 stall extensions, 0 timeouts); ingest 121349 ms.

| check | kind | result | detail |
| --- | --- | --- | --- |
| export p=1: ffmpeg decodes the file without errors | hard | pass | clean |
| export p=1: exact frame count and timestamps | hard | pass | 300/300 frames, pts monotonic=true, step=true |
| export p=1: every layer of every frame is the right source frame | hard | pass | 1200/1200 layer-frames |
| export p=1: segment encoders produced identical parameter sets | hard | pass | true |
| export p=1: progress reached 100% and confirmed frames never decreased | hard | pass | final 100%, 425 progress events |
| export p=3: ffmpeg decodes the file without errors | hard | pass | clean |
| export p=3: exact frame count and timestamps | hard | pass | 300/300 frames, pts monotonic=true, step=true |
| export p=3: every layer of every frame is the right source frame | hard | pass | 1200/1200 layer-frames |
| export p=3: segment encoders produced identical parameter sets | hard | pass | true |
| export p=3: progress reached 100% and confirmed frames never decreased | hard | pass | final 100%, 712 progress events |
| best export >= 2x realtime | perf | MISS | 0.08x |

## Export resilience: one worker crashes, one hangs; the export must still be exact

`export-faults` took 264.6 s, peak browser memory 5906 MB.

**Failures observed by the coordinator**

| segment | attempt | at (ms) | reason |
| --- | --- | --- | --- |
| 1 | 0 | 51839 | WorkerCrash: worker crashed: Uncaught Error: injected crash (fault injection) |
| 3 | 0 | 195202 | watchdog: no progress for 60060ms (limit 60000ms) |

**Segments**

| segment | frames | attempts | worker | time | decode wait | compose | encode wait |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 0-59 | 1 | 0 | 93875.0 ms | 2281.0 ms | 90530.0 ms | 0.0 ms |
| 1 | 60-119 | 2 | 3 | 91911.0 ms | 9210.0 ms | 81909.0 ms | 0.0 ms |
| 2 | 120-179 | 1 | 1 | 96098.0 ms | 17442.0 ms | 78036.0 ms | 0.0 ms |
| 3 | 180-239 | 2 | 4 | 51883.0 ms | 13914.0 ms | 37590.0 ms | 0.0 ms |
| 4 | 240-299 | 1 | 1 | 116301.0 ms | 69053.0 ms | 46730.0 ms | 0.0 ms |
| 5 | 300-359 | 1 | 3 | 111010.0 ms | 71122.0 ms | 39477.0 ms | 0.0 ms |

| check | kind | result | detail |
| --- | --- | --- | --- |
| crash detected and the segment retried on a fresh worker | hard | pass | WorkerCrash: worker crashed: Uncaught Error: injected crash (fault injection) \| watchdog: no progress for 60060ms (limit 60000ms) |
| hang detected by the watchdog and retried | hard | pass | watchdog 3000 ms |
| no failures besides the two injected ones | perf | pass | 2 retries, both injected |
| faulted export: ffmpeg decodes the file without errors | hard | pass | clean |
| faulted export: exact frame count and timestamps | hard | pass | 360/360 frames, pts monotonic=true, step=true |
| faulted export: every layer of every frame is the right source frame | hard | pass | 1440/1440 layer-frames |
| faulted export: segment encoders produced identical parameter sets | hard | pass | true |
| progress honest: confirmed frames monotonic, lost work subtracted, ends at 100% | hard | pass | final 100%, largest drop -6.66 pts |

## GPU device loss during playback (driver reset / GPU process crash)

`gpu-loss` took 67.7 s, peak browser memory 3904 MB.

**Recovery**

| recovery | playback fps | dropped | seeks after recovery | verified |
| --- | --- | --- | --- | --- |
| 2109.0 ms | 0.82 | 175/180 | 1695.9 / 3395.3 / 3396.6 | 30/30 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| engine recovered and renders correct frames afterwards | hard | pass | 30/30 |
| playback continued through the loss (clock never stopped) | hard | pass | 5 frames presented over 6094 ms |
| recovery <= 1000 ms | perf | MISS | 2109.0 ms |
| no stray GPU validation errors after recovery | hard | pass | 0 |

## Editor UI: load media, pick a preset, play, pause

`ui` took 10.6 s, peak browser memory 3771 MB.

**Editor page**

| boot to presets | presets | status chips | playhead after 3 s | stats after pause |
| --- | --- | --- | --- | --- |
| 4051.0 ms | Single clip, 4-up grid, 16-up grid, Cut-heavy | GPU · google swiftshader (software) \| H.264 decode · software \| encode · software \| isolated | 00:00:02:14 | 0.97 fps · 91 dropped · 1 late |

Screenshot: ui.png in the results folder.

| check | kind | result | detail |
| --- | --- | --- | --- |
| editor boots, loads the test media and offers timeline presets | hard | pass | 4 presets after 4051.0 ms |
| play moves the playhead; pause stops and reports playback stats | hard | pass | button "Pause", playhead 00:00:02:14 after 3 s, "0.97 fps · 91 dropped · 1 late" |
| no errors on the page | hard | pass | none |

## Targets

| target | value |
| --- | --- |
| coldSeekP95Ms | 250 |
| coldSeek4kP95Ms | 400 |
| proxySeekP95Ms | 60 |
| warmSeekP95Ms | 16.7 |
| stepForwardP95Ms | 33 |
| maxDropPct | 1 |
| originalsRealtimeTracks | 4 |
| proxiesRealtimeTracks | 16 |
| cutHeavyMaxDropPct | 2 |
| proxyDragExactPct | 80 |
| proxyFlingUpdatesPerSec | 30 |
| exportRealtimeFactor | 2 |
| gpuRecoveryMs | 1000 |
| soakGrowthBytes | 300 MB |
