import { BufferTarget, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output, VideoSampleSink } from 'mediabunny';
import { Asset } from './asset';
import { pickEncoderConfig } from './codecs';

export interface ProxyOptions {
  height: number;
  /** Short GOP is the point of a proxy: worst-case seek decodes `gop - 1` frames. */
  gop: number;
  bitrate: number;
}

export interface ProxyReport {
  assetId: string;
  width: number;
  height: number;
  frames: number;
  bytes: number;
  ms: number;
  realtimeFactor: number;
  hardwareEncode: boolean;
  codec: string;
}

/**
 * Transcode an asset to a small, short-GOP H.264 proxy entirely client-side.
 * Timestamps are preserved, so frame N of the proxy is frame N of the original.
 */
export async function buildProxy(asset: Asset, opts: ProxyOptions): Promise<{ proxy: Asset; report: ProxyReport }> {
  const t0 = performance.now();
  const height = Math.min(opts.height, asset.height) & ~1;
  const width = Math.round((asset.width * height) / asset.height / 2) * 2;
  const { config, hardware } = await pickEncoderConfig(width, height, asset.fps, opts.bitrate);

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('2D canvas unavailable for proxy scaling');

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const source = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(source);
  await output.start();

  let muxChain: Promise<void> = Promise.resolve();
  let encodeError: unknown = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const packet = EncodedPacket.fromEncodedChunk(chunk);
      muxChain = muxChain.then(() => source.add(packet, meta));
    },
    error: (e) => {
      encodeError = e;
    },
  });
  encoder.configure(config);

  let frames = 0;
  try {
    const sink = new VideoSampleSink(asset.track);
    for await (const sample of sink.samples()) {
      if (encodeError) throw encodeError;
      try {
        sample.draw(ctx, 0, 0, width, height);
        const vf = new VideoFrame(canvas, { timestamp: sample.microsecondTimestamp, duration: sample.microsecondDuration });
        while (encoder.encodeQueueSize > 8) await new Promise((r) => encoder.addEventListener('dequeue', r, { once: true }));
        encoder.encode(vf, { keyFrame: frames % opts.gop === 0 });
        vf.close();
      } finally {
        sample.close();
      }
      frames++;
    }
    await encoder.flush();
    if (encodeError) throw encodeError;
    await muxChain;
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }

  const buffer = output.target.buffer;
  if (!buffer) throw new Error('proxy muxer produced no data');
  const blob = new Blob([buffer], { type: 'video/mp4' });
  const proxy = await Asset.open(`${asset.id}~proxy`, blob, { name: `${asset.name} (proxy)`, sourceId: asset.sourceId, isProxy: true });

  if (proxy.frameCount !== asset.frameCount) {
    proxy.dispose();
    throw new Error(`${asset.id}: proxy has ${proxy.frameCount} frames, original has ${asset.frameCount}`);
  }
  for (let f = 0; f < proxy.frameCount; f++) {
    if (Math.abs(proxy.ptsUs[f] - asset.ptsUs[f]) > 1000) {
      proxy.dispose();
      throw new Error(`${asset.id}: proxy frame ${f} is at ${proxy.ptsUs[f]}µs, original at ${asset.ptsUs[f]}µs`);
    }
  }

  const ms = performance.now() - t0;
  return {
    proxy,
    report: {
      assetId: asset.id,
      width,
      height,
      frames,
      bytes: blob.size,
      ms: Math.round(ms),
      realtimeFactor: Math.round((asset.durationS / (ms / 1000)) * 100) / 100,
      hardwareEncode: hardware,
      codec: config.codec,
    },
  };
}
