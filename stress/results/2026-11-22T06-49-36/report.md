# Cardboard NLE engine: end-to-end stress test

**Result: PASS.** Correctness checks 92/92 passed. Performance targets 30/32 met.

|  |  |
| --- | --- |
| Started | 2026-11-22T06:49:36.914Z |
| Duration | 534 s |
| Host | Windows_NT 10.0.26200 (x64), 13th Gen Intel(R) Core(TM) i5-13500HX (20 threads), 16 GB RAM |
| Browser | chrome channel (headless, default GPU); Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 |
| GPU adapter | intel / gen-12lp /  |
| H.264 in WebCodecs | H.264 1080p30: decode HW, encode HW; H.264 2160p30: decode HW, encode HW |

## Failures and missed targets

| scenario | kind | check | detail |
| --- | --- | --- | --- |
| playback | MISS | proxies: >= 16 tracks in realtime (<= 1% dropped or late) | 8 tracks |
| export | MISS | best export >= 2x realtime | 1.88x |

## Test media self-check (ffmpeg decodes every source frame, barcodes read back)

`media` took 23.4 s, peak browser memory 868 MB, GPU 0 MB.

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
| H.264 1080p30 | true | true | true | true |
| H.264 2160p30 | true | true | true | true |

**Imported sources**

| file | codec | size | frames | keys | max GOP | reorder | decoder | index time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 | avc1.640028 | 1920x1080 | 900 | 30 | 30 | 1 | HW | 34.3 ms |
| src-b.mp4 | avc1.640028 | 1920x1080 | 900 | 8 | 120 | 2 | HW | 37.0 ms |
| src-c.mp4 | avc1.640028 | 1920x1080 | 900 | 15 | 60 | 0 | HW | 39.5 ms |
| src-d.mp4 | avc1.640028 | 1920x1080 | 900 | 30 | 30 | 1 | HW | 42.5 ms |
| src-f.mp4 | avc1.640028 | 1920x1080 | 900 | 15 | 60 | 1 | HW | 45.7 ms |
| src-g.mp4 | avc1.640028 | 1920x1080 | 900 | 10 | 90 | 1 | HW | 47.9 ms |
| src-h.mp4 | avc1.640028 | 1920x1080 | 900 | 60 | 15 | 0 | HW | 50.1 ms |
| src-i.mp4 | avc1.640028 | 1920x1080 | 900 | 20 | 45 | 2 | HW | 52.8 ms |
| src-e4k.mp4 | avc1.640033 | 3840x2160 | 300 | 5 | 60 | 1 | HW | 53.4 ms |

| check | kind | result | detail |
| --- | --- | --- | --- |
| WebGPU adapter available | hard | pass | intel gen-12lp |
| Hardware GPU (not a software fallback adapter) | perf | pass | hardware adapter |
| H.264 decode available (WebCodecs) | hard | pass | hardware=true software=true |
| H.264 encode available (WebCodecs) | hard | pass | hardware=true software=true |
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

`seek` took 74.9 s, peak browser memory 1601 MB, GPU 0 MB.

**originals: latency p50 / p95 / p99 in ms, from request until the composite finished on the GPU. Cold = empty frame cache.**

| source | structure | cold seek | packets/seek | cached seek | step +1 | step -1 | cold submit p50 | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 | GOP 30, B=2 | 27.2 / 38.9 / 45.5 | 18.2 | 3.6 / 5.2 / 9.1 | 3.2 / 5.1 / 8.1 | 3.7 / 31.2 / 72.7 | 8.2 | 290/290 |
| src-b.mp4 | GOP 120 open, B=3 | 91.0 / 152.9 / 164.6 | 58.1 | 4.0 / 5.4 / 14.9 | 3.5 / 5.6 / 8.7 | 3.9 / 40.9 / 109.2 | 64.8 | 290/290 |
| src-c.mp4 | GOP 60, B=0 | 31.2 / 52.8 / 60.3 | 30.8 | 3.9 / 5.4 / 11.9 | 3.5 / 6.0 / 11.9 | 3.9 / 37.1 / 78.0 | 20.4 | 290/290 |
| src-e4k.mp4 | GOP 60, B=2 | 137.4 / 252.7 / 263.6 | 29.7 | 4.0 / 5.1 / 15.8 | 4.0 / 8.0 / 8.1 | 3.7 / 152.5 / 263.8 | 36.1 | 290/290 |

Decoder start points refused by the browser (non-IDR keys): 0. Learned decoder output delay beyond B-frame reordering: e4k=1 frames.

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals src-a.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| originals src-a.mp4: cold seek p95 <= 250 ms | perf | pass | 38.9 ms |
| originals src-a.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.2 ms |
| originals src-a.mp4: step forward p95 <= 33 ms | perf | pass | 5.1 ms |
| originals src-b.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| originals src-b.mp4: cold seek p95 <= 250 ms | perf | pass | 152.9 ms |
| originals src-b.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.4 ms |
| originals src-b.mp4: step forward p95 <= 33 ms | perf | pass | 5.6 ms |
| originals src-c.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| originals src-c.mp4: cold seek p95 <= 250 ms | perf | pass | 52.8 ms |
| originals src-c.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.4 ms |
| originals src-c.mp4: step forward p95 <= 33 ms | perf | pass | 6.0 ms |
| originals src-e4k.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| originals src-e4k.mp4: cold seek p95 <= 400 ms | perf | pass | 252.7 ms |
| originals src-e4k.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.1 ms |
| originals src-e4k.mp4: step forward p95 <= 33 ms | perf | pass | 8.0 ms |

## Client-side proxy transcode, then seeks on proxies

`proxy` took 47.5 s, peak browser memory 1973 MB, GPU 0 MB.

**540p proxies, GOP 10 (wall time 29.5 s for 250 s of media)**

| source | proxy size | frames | MB | time | x realtime | encoder |
| --- | --- | --- | --- | --- | --- | --- |
| a | 960x540 | 900 | 13.4 | 6535.0 ms | 4.59 | avc1.64001f HW |
| b | 960x540 | 900 | 12.4 | 6550.0 ms | 4.58 | avc1.64001f HW |
| c | 960x540 | 900 | 13.1 | 6608.0 ms | 4.54 | avc1.64001f HW |
| d | 960x540 | 900 | 12.8 | 6602.0 ms | 4.54 | avc1.64001f HW |
| e4k | 960x540 | 300 | 3.9 | 2721.0 ms | 3.68 | avc1.64001f HW |
| f | 960x540 | 900 | 13.3 | 6808.0 ms | 4.41 | avc1.64001f HW |
| g | 960x540 | 900 | 12.5 | 6807.0 ms | 4.41 | avc1.64001f HW |
| h | 960x540 | 900 | 13.1 | 6814.0 ms | 4.4 | avc1.64001f HW |
| i | 960x540 | 900 | 12.8 | 6809.0 ms | 4.41 | avc1.64001f HW |

**proxies: latency p50 / p95 / p99 in ms, from request until the composite finished on the GPU. Cold = empty frame cache.**

| source | structure | cold seek | packets/seek | cached seek | step +1 | step -1 | cold submit p50 | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| src-a.mp4 (proxy) | GOP 30, B=2 | 12.7 / 18.3 / 38.3 | 13.6 | 3.9 / 5.5 / 7.6 | 4.0 / 5.7 / 6.1 | 4.1 / 23.0 / 34.5 | 7.8 | 290/290 |
| src-b.mp4 (proxy) | GOP 120 open, B=3 | 12.3 / 17.8 / 295.3 | 13.8 | 3.6 / 5.3 / 6.0 | 3.5 / 5.8 / 6.1 | 3.8 / 22.5 / 28.1 | 7.5 | 290/290 |
| src-e4k.mp4 (proxy) | GOP 60, B=2 | 11.9 / 23.2 / 29.8 | 13.2 | 3.4 / 5.0 / 7.6 | 3.6 / 4.9 / 5.7 | 4.0 / 27.4 / 30.3 | 7.5 | 290/290 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| proxies built and frame-aligned with originals | hard | pass | 9/9 (frame count and every timestamp checked) |
| proxies src-a.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| proxies src-a.mp4: cold seek p95 <= 60 ms | perf | pass | 18.3 ms |
| proxies src-a.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.5 ms |
| proxies src-a.mp4: step forward p95 <= 33 ms | perf | pass | 5.7 ms |
| proxies src-b.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| proxies src-b.mp4: cold seek p95 <= 60 ms | perf | pass | 17.8 ms |
| proxies src-b.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.3 ms |
| proxies src-b.mp4: step forward p95 <= 33 ms | perf | pass | 5.8 ms |
| proxies src-e4k.mp4: every seek shows the exact frame | hard | pass | 290 verified |
| proxies src-e4k.mp4: cold seek p95 <= 60 ms | perf | pass | 23.2 ms |
| proxies src-e4k.mp4: cached seek p95 <= 16.7 ms | perf | pass | 5.0 ms |
| proxies src-e4k.mp4: step forward p95 <= 33 ms | perf | pass | 4.9 ms |

## Scrubbing: a new playhead target every 16.7 ms, latest wins

`scrub` took 32.2 s, peak browser memory 2231 MB, GPU 0 MB.

**Scrub results**

| case | updates/s | on target | lag p50 / p95 (frames) | latency p50/p95/p99 | superseded | verified |
| --- | --- | --- | --- | --- | --- | --- |
| a drag (2x realtime) | 59.6 | 94.6% | 0 / 1 | 8.9 / 42.9 / 135.0 | 0 | 80/80 |
| a fling (up to 25x) | 29.8 | 47.5% | 12 / 193 | 7.1 / 42.5 / 55.3 | 108 | 39/39 |
| b drag (2x realtime) | 58.1 | 76.3% | 0 / 4 | 7.6 / 103.2 / 150.1 | 3 | 79/79 |
| b fling (up to 25x) | 45.7 | 65.8% | 0 / 76 | 6.5 / 70.0 / 89.9 | 33 | 61/61 |
| a proxy drag (2x realtime) | 60 | 99.6% | 0 / 0 | 5.5 / 12.5 / 34.1 | 0 | 80/80 |
| a proxy fling (up to 25x) | 47.2 | 76.7% | 0 / 166 | 6.0 / 31.5 / 46.5 | 38 | 61/61 |
| b proxy drag (2x realtime) | 59.9 | 99.6% | 0 / 0 | 5.7 / 13.8 / 32.1 | 0 | 80/80 |
| b proxy fling (up to 25x) | 36.2 | 57.9% | 0 / 255 | 6.5 / 30.6 / 40.7 | 81 | 49/49 |

Learned decoder output delay beyond B-frame reordering, per source: b~proxy=8 frames.

| check | kind | result | detail |
| --- | --- | --- | --- |
| scrub a drag (2x realtime): every displayed frame is the requested frame | hard | pass | 80 verified |
| scrub a fling (up to 25x): every displayed frame is the requested frame | hard | pass | 39 verified |
| scrub b drag (2x realtime): every displayed frame is the requested frame | hard | pass | 79 verified |
| scrub b fling (up to 25x): every displayed frame is the requested frame | hard | pass | 61 verified |
| scrub a proxy drag (2x realtime): every displayed frame is the requested frame | hard | pass | 80 verified |
| scrub a proxy drag (2x realtime): on target >= 80% of ticks | perf | pass | 99.6% |
| scrub a proxy fling (up to 25x): every displayed frame is the requested frame | hard | pass | 61 verified |
| scrub a proxy fling (up to 25x): >= 30 updates/s | perf | pass | 47.2/s |
| scrub b proxy drag (2x realtime): every displayed frame is the requested frame | hard | pass | 80 verified |
| scrub b proxy drag (2x realtime): on target >= 80% of ticks | perf | pass | 99.6% |
| scrub b proxy fling (up to 25x): every displayed frame is the requested frame | hard | pass | 49 verified |
| scrub b proxy fling (up to 25x): >= 30 updates/s | perf | pass | 36.2/s |

## Realtime multi-track playback (1080p30 sources, grid layout, 1280x720 preview)

`playback` took 91.6 s, peak browser memory 2959 MB, GPU 0 MB.

**8 s per run. Missed = dropped or shown late (decode behind; at most 5 frames late). Worker time = share of wall time in decode() / output+ingest / playback ticks.**

| media | tracks | fps | dropped | late | missed % | max run | decoded fps | tick gap p95 | worker time | pre-roll | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| originals | 1 | 29.98 | 0/240 | 0 | 0.00% | 0 | 31 | 46 ms | 0.3% / 1% / 0.8% | 46 ms | 23/23 |
| originals | 2 | 29.96 | 0/240 | 0 | 0.00% | 0 | 62.3 | 47 ms | 0.5% / 2% / 0.7% | 153 ms | 23/23 |
| originals | 4 | 29.97 | 0/240 | 0 | 0.00% | 0 | 124.4 | 47 ms | 0.9% / 3.4% / 0.8% | 210 ms | 23/23 |
| originals | 8 | 30 | 0/240 | 0 | 0.00% | 0 | 249.3 | 44 ms | 1.9% / 7.4% / 1% | 435 ms | 23/23 |
| originals | 16 | 1.75 | 226/240 | 1 | 94.58% | 222 | 501.3 | 6 ms | 3.3% / 9.4% / 2.4% | 928 ms | 1/1 |
| proxies | 1 | 29.96 | 0/240 | 0 | 0.00% | 0 | 31.3 | 47 ms | 0.1% / 1% / 0.8% | 150 ms | 23/23 |
| proxies | 2 | 30 | 0/240 | 0 | 0.00% | 0 | 62.6 | 47 ms | 0.2% / 1.7% / 0.7% | 103 ms | 23/23 |
| proxies | 4 | 30 | 0/240 | 0 | 0.00% | 0 | 125.4 | 46 ms | 0.3% / 3.5% / 0.8% | 541 ms | 23/23 |
| proxies | 8 | 29.96 | 0/240 | 0 | 0.00% | 0 | 250 | 47 ms | 0.5% / 5.3% / 0.8% | 573 ms | 23/23 |
| proxies | 16 | 9.49 | 164/240 | 0 | 68.33% | 9 | 484.7 | 17 ms | 1.4% / 8.7% / 1.8% | 683 ms | 7/7 |

Frame cache peak 513 MB of 512 MB budget; 73 decoder lanes created, 0 steals.

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals x1: sampled frames on screen are the right frames | hard | pass | 23 verified |
| originals x2: sampled frames on screen are the right frames | hard | pass | 23 verified |
| originals x4: sampled frames on screen are the right frames | hard | pass | 23 verified |
| originals x8: sampled frames on screen are the right frames | hard | pass | 23 verified |
| originals x16: sampled frames on screen are the right frames | hard | pass | 1 verified |
| proxies x1: sampled frames on screen are the right frames | hard | pass | 23 verified |
| proxies x2: sampled frames on screen are the right frames | hard | pass | 23 verified |
| proxies x4: sampled frames on screen are the right frames | hard | pass | 23 verified |
| proxies x8: sampled frames on screen are the right frames | hard | pass | 23 verified |
| proxies x16: sampled frames on screen are the right frames | hard | pass | 7 verified |
| originals: >= 4 tracks in realtime (<= 1% dropped or late) | perf | pass | 8 tracks |
| proxies: >= 16 tracks in realtime (<= 1% dropped or late) | perf | MISS | 8 tracks |

## Dense edit: 4 tracks of back-to-back 10-30 frame clips from random in-points

`cuts` took 61.7 s, peak browser memory 3284 MB, GPU 0 MB.

**720 clips on the timeline, first 30 s played**

| media | cuts played | fps | dropped | late | missed % | drops near cuts | max run | decoder restarts | verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| originals | 185 | 27.73 | 68/900 | 0 | 7.56% | 47 | 39 | 178 | 83/83 |
| proxies | 185 | 29.46 | 16/900 | 1 | 1.89% | 4 | 16 | 189 | 88/88 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| originals: sampled frames are correct across cuts | hard | pass | 83 verified |
| proxies: sampled frames are correct across cuts | hard | pass | 88 verified |
| proxies: <= 2% dropped or late | perf | pass | 1.89% |

## Soak: playback + seek storms + scrubs on 8 tracks, watching for leaks

`soak` took 97.8 s, peak browser memory 3124 MB, GPU 0 MB.

**Engine state after each round**

| t (s) | cache MB | GPU textures MB | lanes | open VideoFrames | pinned |
| --- | --- | --- | --- | --- | --- |
| 17 | 512 | 608 | 8 | 0 | 8 |
| 37 | 512 | 608 | 8 | 0 | 8 |
| 56 | 512 | 608 | 8 | 0 | 8 |
| 75 | 512 | 608 | 8 | 0 | 8 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| no VideoFrame held after the workload settles | hard | pass | 0 open |
| only the displayed frame stays pinned | hard | pass | 8 pinned (<= 8) |
| frame cache stays within budget | hard | pass | peak 513 MB / budget 512 MB |
| GPU texture memory bounded (cache + pool) | hard | pass | 608 MB |
| no GPU validation errors | hard | pass | 0 |
| all verified frames correct during soak | hard | pass | 0 failures over 4 rounds |
| browser memory does not grow (> 300 MB = leak) | hard | pass | first third avg 2979 MB, last third avg 3021 MB (20 samples) |

## Export: 4-layer 1080p timeline, serial vs parallel segment workers, verified by ffmpeg

`export` took 51.8 s, peak browser memory 5512 MB, GPU 0 MB.

**600 frames at 1920x1080, 16 Mbps. Segment time split: waiting for decode / compose / waiting for the encoder.**

| workers | segments | wall time | fps | x realtime | speedup | time split | encoder | MB | layer-frames verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | 10.63 s | 56.6 | 1.88x | 1.00x | 10% / 1% / 88% | avc1.640028 HW | 18.6 | 2400/2400 |
| 2 | 2 | 11.52 s | 52.2 | 1.74x | 0.92x | 18% / 0% / 80% | avc1.640028 HW | 18.4 | 2400/2400 |
| 4 | 4 | 14.57 s | 41.2 | 1.37x | 0.73x | 40% / 0% / 57% | avc1.640028 HW | 18.0 | 2400/2400 |

p=1: decoders fed 2481 packets for 2400 layer-frames (2475 outputs, 4 restarts, 9 stall extensions, 0 timeouts); ingest 492 ms.

p=2: decoders fed 2628 packets for 2400 layer-frames (2613 outputs, 8 restarts, 14 stall extensions, 0 timeouts); ingest 551 ms.

p=4: decoders fed 2857 packets for 2400 layer-frames (2824 outputs, 16 restarts, 27 stall extensions, 0 timeouts); ingest 684 ms.

| check | kind | result | detail |
| --- | --- | --- | --- |
| export p=1: ffmpeg decodes the file without errors | hard | pass | clean |
| export p=1: exact frame count and timestamps | hard | pass | 600/600 frames, pts monotonic=true, step=true |
| export p=1: every layer of every frame is the right source frame | hard | pass | 2400/2400 layer-frames |
| export p=1: segment encoders produced identical parameter sets | hard | pass | true |
| export p=1: progress reached 100% and confirmed frames never decreased | hard | pass | final 100%, 91 progress events |
| export p=2: ffmpeg decodes the file without errors | hard | pass | clean |
| export p=2: exact frame count and timestamps | hard | pass | 600/600 frames, pts monotonic=true, step=true |
| export p=2: every layer of every frame is the right source frame | hard | pass | 2400/2400 layer-frames |
| export p=2: segment encoders produced identical parameter sets | hard | pass | true |
| export p=2: progress reached 100% and confirmed frames never decreased | hard | pass | final 100%, 156 progress events |
| export p=4: ffmpeg decodes the file without errors | hard | pass | clean |
| export p=4: exact frame count and timestamps | hard | pass | 600/600 frames, pts monotonic=true, step=true |
| export p=4: every layer of every frame is the right source frame | hard | pass | 2400/2400 layer-frames |
| export p=4: segment encoders produced identical parameter sets | hard | pass | true |
| export p=4: progress reached 100% and confirmed frames never decreased | hard | pass | final 100%, 209 progress events |
| best export >= 2x realtime | perf | MISS | 1.88x |

## Export resilience: one worker crashes, one hangs; the export must still be exact

`export-faults` took 24.6 s, peak browser memory 4895 MB, GPU 0 MB.

**Failures observed by the coordinator**

| segment | attempt | at (ms) | reason |
| --- | --- | --- | --- |
| 1 | 0 | 2914 | WorkerCrash: worker crashed: Uncaught Error: injected crash (fault injection) |
| 3 | 0 | 17002 | watchdog: no progress for 6030ms (limit 5949ms) |

**Segments**

| segment | frames | attempts | worker | time | decode wait | compose | encode wait |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 0-119 | 1 | 2 | 8300.0 ms | 2100.0 ms | 20.0 ms | 5851.0 ms |
| 1 | 120-239 | 2 | 3 | 6547.0 ms | 1382.0 ms | 22.0 ms | 4732.0 ms |
| 2 | 240-359 | 1 | 0 | 8045.0 ms | 2425.0 ms | 20.0 ms | 5332.0 ms |
| 3 | 360-479 | 2 | 0 | 2776.0 ms | 1424.0 ms | 17.0 ms | 1119.0 ms |
| 4 | 480-599 | 1 | 0 | 3396.0 ms | 1497.0 ms | 18.0 ms | 1767.0 ms |

| check | kind | result | detail |
| --- | --- | --- | --- |
| crash detected and the segment retried on a fresh worker | hard | pass | WorkerCrash: worker crashed: Uncaught Error: injected crash (fault injection) \| watchdog: no progress for 6030ms (limit 5949ms) |
| hang detected by the watchdog and retried | hard | pass | watchdog 3000 ms |
| no failures besides the two injected ones | perf | pass | 2 retries, both injected |
| faulted export: ffmpeg decodes the file without errors | hard | pass | clean |
| faulted export: exact frame count and timestamps | hard | pass | 600/600 frames, pts monotonic=true, step=true |
| faulted export: every layer of every frame is the right source frame | hard | pass | 2400/2400 layer-frames |
| faulted export: segment encoders produced identical parameter sets | hard | pass | true |
| progress honest: confirmed frames monotonic, lost work subtracted, ends at 100% | hard | pass | final 100%, largest drop -2.50 pts |

## GPU device loss during playback (driver reset / GPU process crash)

`gpu-loss` took 15.6 s, peak browser memory 3081 MB, GPU 0 MB.

**Recovery**

| recovery | playback fps | dropped | seeks after recovery | verified |
| --- | --- | --- | --- | --- |
| 497.0 ms | 24.66 | 32/180 | 278.9 / 508.9 / 540.9 | 30/30 |

| check | kind | result | detail |
| --- | --- | --- | --- |
| engine recovered and renders correct frames afterwards | hard | pass | 30/30 |
| playback continued through the loss (clock never stopped) | hard | pass | 148 frames presented over 6001 ms |
| recovery <= 1000 ms | perf | pass | 497.0 ms |
| no stray GPU validation errors after recovery | hard | pass | 0 |

## Editor UI: load media, pick a preset, play, pause

`ui` took 6.0 s, peak browser memory 2870 MB, GPU 0 MB.

**Editor page**

| boot to presets | presets | status chips | playhead after 3 s | stats after pause |
| --- | --- | --- | --- | --- |
| 2056.0 ms | Single clip, 4-up grid, 16-up grid, Cut-heavy | GPU · intel gen-12lp \| H.264 decode · hardware \| encode · hardware \| isolated | 00:00:02:28 | 29.96 fps · 1 dropped |

Screenshot: ui.png in the results folder.

| check | kind | result | detail |
| --- | --- | --- | --- |
| editor boots, loads the test media and offers timeline presets | hard | pass | 4 presets after 2056.0 ms |
| play moves the playhead; pause stops and reports playback stats | hard | pass | button "Pause", playhead 00:00:02:28 after 3 s, "29.96 fps · 1 dropped" |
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
