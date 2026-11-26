import type { PowerPreference } from './gpu';
import type { Timeline } from './timeline';

export interface Fault {
  kind: 'crash' | 'hang';
  /** Inject after this many frames of the segment have been rendered. */
  afterFrames: number;
}

export interface ExportInitMsg {
  type: 'init';
  worker: number;
  assets: { id: string; blob: Blob; sourceId: number | null }[];
  timeline: Timeline;
  width: number;
  height: number;
  powerPreference: PowerPreference;
  cacheBudgetMB: number;
  /**
   * How rendered frames become VideoFrames. 'bitmap' tries the zero-copy canvas path (and probes it);
   * 'readback' never touches a canvas. Decided once per page: where a WebGPU canvas fails, the
   * failure resets the GPU channel and takes down every device on the page, other workers included.
   */
  snapshot: 'bitmap' | 'readback';
}

export interface ExportSegmentMsg {
  type: 'segment';
  segment: number;
  attempt: number;
  start: number;
  end: number;
  gop: number;
  encoder: VideoEncoderConfig;
  fault?: Fault;
}

/** Decoder config without live objects, so it survives postMessage. */
export interface PlainDecoderConfig {
  codec: string;
  codedWidth?: number;
  codedHeight?: number;
  description?: ArrayBuffer;
  colorSpace?: VideoColorSpaceInit;
}

export interface SegmentStats {
  ms: number;
  decodeWaitMs: number;
  /** Composite + canvas snapshot + VideoFrame creation. */
  composeMs: number;
  encodeWaitMs: number;
  frames: number;
  bytes: number;
  decoder: { fed: number; outputs: number; restarts: number; stallExtends: number; timeouts: number; lanes: number; ingestMs: number };
}

export type ExportWorkerMsg =
  | { type: 'ready'; worker: number; initMs: number; adapter: string; snapshot: 'bitmap' | 'readback' }
  | { type: 'progress'; segment: number; attempt: number; rendered: number; encoded: number; decoded: number }
  | {
      type: 'done';
      segment: number;
      attempt: number;
      /** All packet payloads back to back. */
      data: ArrayBuffer;
      /** Per packet: timestampUs, durationUs, offset, size, isKey. */
      index: Float64Array;
      decoderConfig: PlainDecoderConfig;
      stats: SegmentStats;
    }
  | { type: 'error'; segment: number | null; attempt: number | null; error: { name: string; message: string } };
