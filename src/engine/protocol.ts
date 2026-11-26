import type { AssetInfo } from './asset';
import type { LaneStats } from './decoder-lane';
import type {
  AssetInput,
  EngineInit,
  EngineOptions,
  EngineStats,
  EnvInfo,
  PlaybackStats,
  PlayOptions,
  RenderResult,
  ScrubBench,
  SeekBench,
} from './engine';
import type { ProxyOptions, ProxyReport } from './proxy';
import type { Timeline } from './timeline';

/** Everything the main thread can ask the engine worker to do. */
export interface EngineApi {
  init(canvas: OffscreenCanvas, init: EngineInit): Promise<EnvInfo>;
  loadAssets(list: AssetInput[]): Promise<AssetInfo[]>;
  assets(): Promise<AssetInfo[]>;
  setTimeline(t: Timeline): Promise<void>;
  setOptions(o: Partial<EngineOptions>): Promise<void>;
  seek(frame: number, verify?: boolean): Promise<RenderResult>;
  scrubTo(frame: number): Promise<RenderResult | null>;
  play(o: PlayOptions): Promise<PlaybackStats>;
  pause(): Promise<void>;
  benchSeek(p: { frames: number[]; verify: boolean; cold: boolean }): Promise<SeekBench>;
  benchScrub(p: { path: number[]; tickMs: number; verifyEvery: number }): Promise<ScrubBench>;
  buildProxies(p: { assetIds: string[]; options: ProxyOptions; concurrency: number }): Promise<ProxyReport[]>;
  stats(): Promise<EngineStats>;
  laneStats(): Promise<LaneStats[]>;
  clearCache(): Promise<void>;
  releaseResources(): Promise<void>;
  debugDecode(p: { assetId: string; from: number; to: number; queue: number; hardware: boolean; flushAtEnd: boolean; lowLatency?: boolean }): Promise<unknown>;
  simulateGpuLoss(): Promise<{ recoveryMs: number }>;
  dispose(): Promise<void>;
}

export type EngineMethod = keyof EngineApi;

export interface RpcRequest {
  id: number;
  method: EngineMethod;
  args: unknown[];
}

export type RpcResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { name: string; message: string; stack?: string } };

export interface RpcEvent {
  event: string;
  data: unknown;
}
