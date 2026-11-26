import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input, type EncodedPacket, type InputVideoTrack } from 'mediabunny';

/** Tolerance when mapping a source time to the frame on screen at that time. */
const EPS_US = 50;

export interface AssetInfo {
  id: string;
  name: string;
  sourceId: number | null;
  isProxy: boolean;
  codec: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  durationS: number;
  bytes: number;
  keyframes: number;
  gopMax: number;
  gopAvg: number;
  /** Frames that precede a frame in decode order but follow it in presentation order (B-frame depth). */
  reorderDepth: number;
  hardwareDecode: boolean;
  indexMs: number;
}

async function pickDecoderConfig(base: VideoDecoderConfig): Promise<{ config: VideoDecoderConfig; hardware: boolean }> {
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
    // optimizeForLatency disables frame threading in Chromium's software (FFmpeg) decoder: measured
    // 2.1x slower on 1080p H.264. Hardware decoders lose nothing, so only they get it.
    const config: VideoDecoderConfig = { ...base, hardwareAcceleration, optimizeForLatency: hardwareAcceleration === 'prefer-hardware' };
    const support = await VideoDecoder.isConfigSupported(config);
    if (support.supported) return { config, hardware: hardwareAcceleration === 'prefer-hardware' };
  }
  throw new Error(`VideoDecoder does not support ${base.codec} ${base.codedWidth}x${base.codedHeight}`);
}

/**
 * A demuxed source plus the frame index needed for frame-accurate random access.
 *
 * "frame" always means presentation-order index (0 = first frame on screen).
 * "decode index" means position in decode order (the order packets must be fed to the decoder).
 */
export class Asset {
  readonly packetCount: number;
  readonly frameCount: number;
  /** Presentation order: pts in µs, normalized so the first frame is 0. */
  readonly ptsUs: Float64Array;
  readonly frameToDecode: Int32Array;
  readonly decodeToFrame: Int32Array;
  /** Decode order: raw chunk timestamp (µs) as seen by the decoder. */
  readonly rawPtsOfDecode: Float64Array;
  readonly frameOfRawPts = new Map<number, number>();
  readonly seqToDecode = new Map<number, number>();
  /** Decode indices of key packets, ascending (keys are never reordered relative to each other). */
  readonly keys: Int32Array;
  /** Per frame: position in `keys` of the last key at or before it in presentation order. */
  private readonly keyOfFrame: Int32Array;
  /** Keys the browser refused to start decoding from (e.g. non-IDR open-GOP I-frames). */
  private readonly badStarts = new Set<number>();
  private readonly goodStarts = new Set<number>();
  readonly firstDecodableFrame: number;
  readonly reorderDepth: number;
  readonly fps: number;
  readonly durationS: number;
  /** NAL length-prefix size for AVC (from avcC); 0 if not AVC / unknown. */
  readonly avcLengthSize: number;
  /** Frames the decoder holds beyond `reorderDepth`; learned at runtime by DecoderLane. */
  latencyPad = 1;
  proxy: Asset | null = null;
  indexMs = 0;

  private constructor(
    readonly id: string,
    readonly name: string,
    readonly sourceId: number | null,
    readonly isProxy: boolean,
    readonly blob: Blob,
    readonly input: Input,
    readonly track: InputVideoTrack,
    readonly sink: EncodedPacketSink,
    readonly decoderConfig: VideoDecoderConfig,
    readonly hardwareDecode: boolean,
    readonly metaPackets: EncodedPacket[],
    readonly width: number,
    readonly height: number,
    readonly codec: string,
  ) {
    const n = metaPackets.length;
    this.packetCount = n;
    this.frameCount = n;
    this.rawPtsOfDecode = new Float64Array(n);
    const order = new Int32Array(n);
    for (let d = 0; d < n; d++) {
      const p = metaPackets[d];
      this.rawPtsOfDecode[d] = p.microsecondTimestamp;
      order[d] = d;
      if (this.seqToDecode.has(p.sequenceNumber)) throw new Error(`${id}: duplicate packet sequence number ${p.sequenceNumber}`);
      this.seqToDecode.set(p.sequenceNumber, d);
    }
    order.sort((a, b) => this.rawPtsOfDecode[a] - this.rawPtsOfDecode[b] || a - b);

    this.frameToDecode = order;
    this.decodeToFrame = new Int32Array(n);
    this.ptsUs = new Float64Array(n);
    const t0 = this.rawPtsOfDecode[order[0]];
    for (let f = 0; f < n; f++) {
      const d = order[f];
      this.decodeToFrame[d] = f;
      this.ptsUs[f] = this.rawPtsOfDecode[d] - t0;
      const raw = this.rawPtsOfDecode[d];
      if (this.frameOfRawPts.has(raw)) throw new Error(`${id}: two frames share timestamp ${raw}µs`);
      this.frameOfRawPts.set(raw, f);
    }

    const keyList: number[] = [];
    for (let d = 0; d < n; d++) if (metaPackets[d].type === 'key') keyList.push(d);
    if (keyList.length === 0) throw new Error(`${id}: no key frames`);
    this.keys = Int32Array.from(keyList);
    const keyPos = new Map<number, number>();
    keyList.forEach((d, i) => keyPos.set(d, i));
    this.keyOfFrame = new Int32Array(n);
    let current = -1;
    for (let f = 0; f < n; f++) {
      const k = keyPos.get(order[f]);
      if (k !== undefined) current = k;
      this.keyOfFrame[f] = Math.max(0, current);
    }
    // Leading frames before the first key (in presentation order) cannot be decoded correctly.
    this.firstDecodableFrame = this.decodeToFrame[keyList[0]];

    let reorder = 0;
    for (let d = 0; d < n; d++) {
      const f = this.decodeToFrame[d];
      let c = 0;
      for (let j = Math.max(0, d - 32); j < d; j++) if (this.decodeToFrame[j] > f) c++;
      if (c > reorder) reorder = c;
    }
    this.reorderDepth = reorder;

    const last = n - 1;
    const frameDur = n > 1 ? this.ptsUs[last] / last : metaPackets[0].microsecondDuration || 33_333;
    this.fps = Math.round((1e6 / frameDur) * 1000) / 1000;
    this.durationS = (this.ptsUs[last] + frameDur) / 1e6;

    const desc = decoderConfig.description;
    let lengthSize = 0;
    if (decoderConfig.codec.startsWith('avc') && desc) {
      const b = ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : new Uint8Array(desc);
      if (b.length > 4 && b[0] === 1) lengthSize = (b[4] & 3) + 1;
    }
    this.avcLengthSize = lengthSize;
  }

  static async open(
    id: string,
    blob: Blob,
    opts: { name?: string; sourceId?: number | null; isProxy?: boolean } = {},
  ): Promise<Asset> {
    const t0 = performance.now();
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track) throw new Error(`${id}: no video track`);
      const base = await track.getDecoderConfig();
      if (!base) throw new Error(`${id}: codec not recognized`);
      const { config, hardware } = await pickDecoderConfig(base);
      const sink = new EncodedPacketSink(track);
      const metas: EncodedPacket[] = [];
      for await (const p of sink.packets(undefined, undefined, { metadataOnly: true })) metas.push(p);
      if (metas.length === 0) throw new Error(`${id}: no packets`);
      const asset = new Asset(
        id,
        opts.name ?? id,
        opts.sourceId ?? null,
        opts.isProxy ?? false,
        blob,
        input,
        track,
        sink,
        config,
        hardware,
        metas,
        await track.getDisplayWidth(),
        await track.getDisplayHeight(),
        (await track.getCodecParameterString()) ?? base.codec,
      );
      asset.indexMs = Math.round((performance.now() - t0) * 10) / 10;
      return asset;
    } catch (e) {
      input.dispose();
      throw e;
    }
  }

  /** The frame on screen at source time `tUs` (µs from the first frame). */
  frameAt(tUs: number): number {
    const p = this.ptsUs;
    let lo = this.firstDecodableFrame;
    let hi = p.length - 1;
    if (tUs <= p[lo]) return lo;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid] <= tUs + EPS_US) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Decode index to start a decoder run from so that frame `f` comes out correct. */
  startFor(f: number): number {
    let k = this.keyOfFrame[Math.max(f, this.firstDecodableFrame)];
    while (k > 0 && this.badStarts.has(this.keys[k])) k--;
    return this.keys[k];
  }

  markBadStart(decodeIndex: number): void {
    if (decodeIndex !== this.keys[0]) this.badStarts.add(decodeIndex);
  }

  markGoodStart(decodeIndex: number): void {
    this.goodStarts.add(decodeIndex);
  }

  isGoodStart(decodeIndex: number): boolean {
    return this.goodStarts.has(decodeIndex);
  }

  info(): AssetInfo {
    const keyFrames = Array.from(this.keys, (d) => this.decodeToFrame[d]).sort((a, b) => a - b);
    let gopMax = 0;
    for (let i = 0; i < keyFrames.length; i++) {
      const next = i + 1 < keyFrames.length ? keyFrames[i + 1] : this.frameCount;
      gopMax = Math.max(gopMax, next - keyFrames[i]);
    }
    return {
      id: this.id,
      name: this.name,
      sourceId: this.sourceId,
      isProxy: this.isProxy,
      codec: this.codec,
      width: this.width,
      height: this.height,
      fps: this.fps,
      frameCount: this.frameCount,
      durationS: Math.round(this.durationS * 1000) / 1000,
      bytes: this.blob.size,
      keyframes: this.keys.length,
      gopMax,
      gopAvg: Math.round((this.frameCount / this.keys.length) * 10) / 10,
      reorderDepth: this.reorderDepth,
      hardwareDecode: this.hardwareDecode,
      indexMs: this.indexMs,
    };
  }

  dispose(): void {
    this.input.dispose();
    this.proxy?.dispose();
  }
}
