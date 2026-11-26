import type { PixelBuffer } from './barcode';
import type { Rect } from './timeline';
import { withTimeout } from './util';
import { BufferUsage, MapMode, ShaderStage, TextureUsage } from './webgpu-flags';

/** A broken driver stack can leave adapter/device requests pending forever; turn that into an error. */
const GPU_INIT_TIMEOUT_MS = 20_000;

const LAYER_STRIDE = 256; // minUniformBufferOffsetAlignment
const MAX_LAYERS = 64;
/** Cache textures use this format; decoded frames are converted to RGB once, on ingest. */
const FRAME_FORMAT: GPUTextureFormat = 'rgba8unorm';

const VS_OUT = /* wgsl */ `
struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};`;

/** VideoFrame (texture_external, any YUV layout) -> owned RGBA texture at display size. */
const BLIT_WGSL = /* wgsl */ `${VS_OUT}
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var src: texture_external;
@group(0) @binding(2) var<uniform> tap: vec4f;

@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VOut;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, (1.0 - p[i].y) * 0.5);
  return o;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  // 4 bilinear taps a quarter destination-pixel apart: a cheap box filter for >=1.5x downscales.
  let o = tap.xy;
  var c = textureSampleBaseClampToEdge(src, linearSampler, in.uv + vec2f(-o.x, -o.y));
  c += textureSampleBaseClampToEdge(src, linearSampler, in.uv + vec2f(o.x, -o.y));
  c += textureSampleBaseClampToEdge(src, linearSampler, in.uv + vec2f(-o.x, o.y));
  c += textureSampleBaseClampToEdge(src, linearSampler, in.uv + vec2f(o.x, o.y));
  return vec4f(c.rgb * 0.25, 1.0);
}`;

/** Fallback ingest: same filter, sampling a regular texture that copyExternalImageToTexture filled. */
const BLIT_2D_WGSL = /* wgsl */ `${VS_OUT}
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var<uniform> tap: vec4f;

@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VOut;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, (1.0 - p[i].y) * 0.5);
  return o;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let o = tap.xy;
  var c = textureSample(src, linearSampler, in.uv + vec2f(-o.x, -o.y));
  c += textureSample(src, linearSampler, in.uv + vec2f(o.x, -o.y));
  c += textureSample(src, linearSampler, in.uv + vec2f(-o.x, o.y));
  c += textureSample(src, linearSampler, in.uv + vec2f(o.x, o.y));
  return vec4f(c.rgb * 0.25, 1.0);
}`;

/**
 * Last-resort ingest: raw planes copied out of the VideoFrame (VideoFrame.copyTo), uploaded with
 * writeTexture, converted to RGB here. Works on any WebGPU device, including SwiftShader.
 * mode.x: 0 = 3-plane YUV (I420), 1 = Y + interleaved UV (NV12), 2 = RGB(A).
 * mode.y: 1 = BT.709, 0 = BT.601. mode.z: 1 = full range.
 */
const BLIT_PLANES_WGSL = /* wgsl */ `${VS_OUT}
@group(0) @binding(0) var linearSampler: sampler;
@group(0) @binding(1) var p0: texture_2d<f32>;
@group(0) @binding(2) var p1: texture_2d<f32>;
@group(0) @binding(3) var p2: texture_2d<f32>;
@group(0) @binding(4) var<uniform> tap: vec4f;
@group(0) @binding(5) var<uniform> mode: vec4f;

@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VOut;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, (1.0 - p[i].y) * 0.5);
  return o;
}

fn rgbAt(uv: vec2f) -> vec3f {
  if (mode.x > 1.5) {
    return textureSampleLevel(p0, linearSampler, uv, 0.0).rgb;
  }
  var y = textureSampleLevel(p0, linearSampler, uv, 0.0).r;
  var c: vec2f;
  if (mode.x > 0.5) {
    c = textureSampleLevel(p1, linearSampler, uv, 0.0).rg;
  } else {
    c = vec2f(textureSampleLevel(p1, linearSampler, uv, 0.0).r, textureSampleLevel(p2, linearSampler, uv, 0.0).r);
  }
  var cb = c.x - 0.5;
  var cr = c.y - 0.5;
  if (mode.z < 0.5) {
    y = (y - 16.0 / 255.0) * (255.0 / 219.0);
    cb = cb * (255.0 / 224.0);
    cr = cr * (255.0 / 224.0);
  }
  if (mode.y > 0.5) {
    return vec3f(y + 1.5748 * cr, y - 0.1873 * cb - 0.4681 * cr, y + 1.8556 * cb);
  }
  return vec3f(y + 1.402 * cr, y - 0.344136 * cb - 0.714136 * cr, y + 1.772 * cb);
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let o = tap.xy;
  let c = rgbAt(in.uv + vec2f(-o.x, -o.y)) + rgbAt(in.uv + vec2f(o.x, -o.y))
        + rgbAt(in.uv + vec2f(-o.x, o.y)) + rgbAt(in.uv + vec2f(o.x, o.y));
  return vec4f(clamp(c * 0.25, vec3f(0.0), vec3f(1.0)), 1.0);
}`;

/** One textured quad per layer: rect, rotation, opacity; premultiplied "over" blending. */
const COMPOSITE_WGSL = /* wgsl */ `${VS_OUT}
struct Layer {
  rect: vec4f,
  params: vec4f, // x: opacity, y: rotation (rad, clockwise), z: output aspect (w / h)
};
@group(0) @binding(0) var<uniform> layer: Layer;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var tex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  var q = array<vec2f, 6>(vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
                          vec2f(0.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0));
  let uv = q[i];
  let r = layer.rect;
  let centre = r.xy + 0.5 * r.zw;
  var d = (uv - 0.5) * r.zw;
  d.x = d.x * layer.params.z;
  let s = sin(layer.params.y);
  let k = cos(layer.params.y);
  d = vec2f(d.x * k - d.y * s, d.x * s + d.y * k);
  d.x = d.x / layer.params.z;
  let p = centre + d;
  var o: VOut;
  o.pos = vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  o.uv = uv;
  return o;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let c = textureSample(tex, linearSampler, in.uv);
  let a = layer.params.x;
  return vec4f(c.rgb * a, a);
}`;

export interface DrawLayer {
  tex: GPUTexture;
  rect: Rect;
  opacity: number;
  rotation: number;
}

export interface AdapterSummary {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
  isFallbackAdapter: boolean;
  powerPreference: string;
  features: string[];
}

/**
 * How decoded frames reach the GPU, tried in this order:
 *  'external': importExternalTexture, zero-copy for hardware-decoded frames.
 *  'copy':     copyExternalImageToTexture into a staging texture, then the scaling blit.
 *  'upload':   VideoFrame.copyTo (raw planes) + writeTexture + YUV->RGB shader. Works everywhere,
 *              e.g. CPU-decoded frames on SwiftShader, at the cost of a CPU copy.
 */
export type IngestPath = 'external' | 'copy' | 'upload';

export type PowerPreference = 'default' | 'low-power' | 'high-performance';

async function requestAdapter(pref: PowerPreference): Promise<{ adapter: GPUAdapter; used: string }> {
  if (!('gpu' in navigator) || !navigator.gpu) throw new Error('WebGPU is not available (navigator.gpu is undefined)');
  const order: (GPUPowerPreference | undefined)[] =
    pref === 'default' ? [undefined, 'low-power', 'high-performance'] : [pref, undefined];
  for (const powerPreference of order) {
    const adapter = await navigator.gpu.requestAdapter(powerPreference ? { powerPreference } : undefined);
    if (adapter) return { adapter, used: powerPreference ?? 'default' };
  }
  throw new Error('navigator.gpu.requestAdapter() returned null for every power preference');
}

export class GpuRenderer {
  readonly device: GPUDevice;
  readonly adapter: AdapterSummary;
  readonly outputFormat: GPUTextureFormat;
  isLost = false;
  private destroyCalled = false;
  ingestPath: IngestPath = 'external';
  ingestFallbackReason = '';
  validationErrors = 0;
  lastValidationError = '';
  ingested = 0;
  composited = 0;
  /** Bytes of every live frame texture (in use + pooled). */
  textureBytes = 0;
  pooledBytes = 0;
  maxPooledBytes = 96 * 1024 * 1024;
  onLost: ((info: GPUDeviceLostInfo) => void) | null = null;

  private readonly sampler: GPUSampler;
  private readonly blitPipeline: GPURenderPipeline;
  private blit2dPipeline: GPURenderPipeline | null = null;
  private planesPipeline: GPURenderPipeline | null = null;
  private readonly staging = new Map<string, GPUTexture>();
  private readonly modeBuffers = new Map<string, GPUBuffer>();
  private readonly compositePipeline: GPURenderPipeline;
  private readonly layerBuffer: GPUBuffer;
  private readonly layerData = new Float32Array((MAX_LAYERS * LAYER_STRIDE) / 4);
  private readonly tapBuffers = new Map<string, GPUBuffer>();
  private readonly pool = new Map<string, GPUTexture[]>();
  private readonly bindGroups = new WeakMap<GPUTexture, GPUBindGroup>();
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();

  static async create(pref: PowerPreference = 'default'): Promise<GpuRenderer> {
    const { adapter, used } = await withTimeout(requestAdapter(pref), GPU_INIT_TIMEOUT_MS, 'navigator.gpu.requestAdapter()');
    const device = await withTimeout(adapter.requestDevice({ label: 'nle-device' }), GPU_INIT_TIMEOUT_MS, 'GPUAdapter.requestDevice()');
    const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
    const summary: AdapterSummary = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      isFallbackAdapter: Boolean(info.isFallbackAdapter),
      powerPreference: used,
      features: [...adapter.features].sort(),
    };
    return new GpuRenderer(device, summary);
  }

  private constructor(device: GPUDevice, adapter: AdapterSummary) {
    this.device = device;
    this.adapter = adapter;
    this.outputFormat = navigator.gpu.getPreferredCanvasFormat();
    // Record who destroys the device: an explicit destroy() and a driver/GPU-process loss both
    // surface as device.lost, and only this tells them apart in a log.
    const destroy = device.destroy.bind(device);
    device.destroy = () => {
      this.destroyCalled = true;
      destroy();
    };
    device.lost.then((info) => {
      this.isLost = true;
      if (!this.destroyCalled && info.reason === 'destroyed') console.warn('[gpu] device reported "destroyed" without a destroy() call');
      this.onLost?.(info);
    });
    device.addEventListener('uncapturederror', (ev) => {
      this.validationErrors++;
      this.lastValidationError = (ev as GPUUncapturedErrorEvent).error.message;
      console.error('[gpu] uncaptured error:', this.lastValidationError);
    });

    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const blitModule = device.createShaderModule({ code: BLIT_WGSL, label: 'blit' });
    this.blitPipeline = device.createRenderPipeline({
      label: 'blit',
      layout: 'auto',
      vertex: { module: blitModule, entryPoint: 'vs' },
      fragment: { module: blitModule, entryPoint: 'fs', targets: [{ format: FRAME_FORMAT }] },
      primitive: { topology: 'triangle-list' },
    });

    const compositeModule = device.createShaderModule({ code: COMPOSITE_WGSL, label: 'composite' });
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: ShaderStage.VERTEX | ShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 1, visibility: ShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: ShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' };
    this.compositePipeline = device.createRenderPipeline({
      label: 'composite',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: compositeModule, entryPoint: 'vs' },
      fragment: {
        module: compositeModule,
        entryPoint: 'fs',
        targets: [{ format: this.outputFormat, blend: { color: over, alpha: over } }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.layerBuffer = device.createBuffer({
      label: 'layers',
      size: MAX_LAYERS * LAYER_STRIDE,
      usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST,
    });
  }

  configureCanvas(ctx: GPUCanvasContext, extraUsage = 0): void {
    ctx.configure({
      device: this.device,
      format: this.outputFormat,
      alphaMode: 'opaque',
      usage: TextureUsage.RENDER_ATTACHMENT | extraUsage,
    });
  }

  createOutputTexture(width: number, height: number): GPUTexture {
    return this.device.createTexture({
      label: 'output',
      size: [width, height],
      format: this.outputFormat,
      usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC | TextureUsage.TEXTURE_BINDING,
    });
  }

  private alloc(w: number, h: number): GPUTexture {
    const free = this.pool.get(`${w}x${h}`);
    const reused = free?.pop();
    if (reused) {
      this.pooledBytes -= w * h * 4;
      return reused;
    }
    this.textureBytes += w * h * 4;
    return this.device.createTexture({
      label: 'frame',
      size: [w, h],
      format: FRAME_FORMAT,
      usage: TextureUsage.TEXTURE_BINDING | TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC,
    });
  }

  /** Return a frame texture to the pool (or destroy it when the pool is full). */
  release(tex: GPUTexture): void {
    const bytes = tex.width * tex.height * 4;
    if (!this.isLost && this.pooledBytes + bytes <= this.maxPooledBytes) {
      const key = `${tex.width}x${tex.height}`;
      let free = this.pool.get(key);
      if (!free) this.pool.set(key, (free = []));
      free.push(tex);
      this.pooledBytes += bytes;
    } else {
      tex.destroy();
      this.textureBytes -= bytes;
    }
  }

  private viewOf(tex: GPUTexture): GPUTextureView {
    let v = this.views.get(tex);
    if (!v) this.views.set(tex, (v = tex.createView()));
    return v;
  }

  private tapBuffer(srcW: number, srcH: number, dstW: number, dstH: number): GPUBuffer {
    const ox = srcW / dstW >= 1.5 ? 0.25 / dstW : 0;
    const oy = srcH / dstH >= 1.5 ? 0.25 / dstH : 0;
    const key = `${ox}:${oy}`;
    let buf = this.tapBuffers.get(key);
    if (!buf) {
      buf = this.device.createBuffer({ size: 16, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buf, 0, new Float32Array([ox, oy, 0, 0]));
      this.tapBuffers.set(key, buf);
    }
    return buf;
  }

  /**
   * Convert a decoded VideoFrame into an owned texture of size w x h.
   * For the GPU paths the caller may close the frame as soon as this returns (work is submitted),
   * which keeps hardware decoders from stalling on unreturned output surfaces. The upload path is
   * asynchronous: the frame must stay open until the returned promise settles.
   */
  ingest(frame: VideoFrame, w: number, h: number): GPUTexture | Promise<GPUTexture> {
    if (this.ingestPath === 'external') {
      try {
        return this.ingestExternal(frame, w, h);
      } catch (e) {
        this.fallBack('copy', e);
      }
    }
    if (this.ingestPath === 'copy') {
      try {
        return this.ingestCopy(frame, w, h);
      } catch (e) {
        this.fallBack('upload', e);
      }
    }
    return this.ingestUpload(frame, w, h);
  }

  private fallBack(path: IngestPath, e: unknown): void {
    const reason = e instanceof Error ? e.message : String(e);
    this.ingestFallbackReason = this.ingestFallbackReason ? `${this.ingestFallbackReason}; ${reason}` : reason;
    console.warn(`[gpu] ${this.ingestPath} ingest failed (${reason}); switching to ${path}`);
    this.ingestPath = path;
  }

  private ingestExternal(frame: VideoFrame, w: number, h: number): GPUTexture {
    const external = this.device.importExternalTexture({ source: frame });
    const tex = this.alloc(w, h);
    const bind = this.device.createBindGroup({
      layout: this.blitPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: external },
        { binding: 2, resource: { buffer: this.tapBuffer(frame.displayWidth, frame.displayHeight, w, h) } },
      ],
    });
    this.blitTo(tex, this.blitPipeline, bind);
    return tex;
  }

  private ingestCopy(frame: VideoFrame, w: number, h: number): GPUTexture {
    const sw = frame.displayWidth;
    const sh = frame.displayHeight;
    const staging = this.stagingTexture(`copy:${sw}x${sh}`, sw, sh, FRAME_FORMAT);
    this.device.queue.copyExternalImageToTexture({ source: frame }, { texture: staging }, [sw, sh]);
    if (!this.blit2dPipeline) {
      const module = this.device.createShaderModule({ code: BLIT_2D_WGSL, label: 'blit-2d' });
      this.blit2dPipeline = this.device.createRenderPipeline({
        label: 'blit-2d',
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: FRAME_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      });
    }
    const tex = this.alloc(w, h);
    const bind = this.device.createBindGroup({
      layout: this.blit2dPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: this.viewOf(staging) },
        { binding: 2, resource: { buffer: this.tapBuffer(sw, sh, w, h) } },
      ],
    });
    this.blitTo(tex, this.blit2dPipeline, bind);
    return tex;
  }

  private stagingTexture(key: string, w: number, h: number, format: GPUTextureFormat): GPUTexture {
    let t = this.staging.get(key);
    if (!t) {
      // One staging texture per plane shape is enough: queue operations run in order.
      t = this.device.createTexture({
        label: `staging-${key}`,
        size: [w, h],
        format,
        usage: TextureUsage.COPY_DST | TextureUsage.TEXTURE_BINDING | TextureUsage.RENDER_ATTACHMENT,
      });
      this.staging.set(key, t);
    }
    return t;
  }

  private modeBuffer(kind: number, bt709: boolean, fullRange: boolean): GPUBuffer {
    const key = `${kind}:${bt709}:${fullRange}`;
    let b = this.modeBuffers.get(key);
    if (!b) {
      b = this.device.createBuffer({ size: 16, usage: BufferUsage.UNIFORM | BufferUsage.COPY_DST });
      this.device.queue.writeBuffer(b, 0, new Float32Array([kind, bt709 ? 1 : 0, fullRange ? 1 : 0, 0]));
      this.modeBuffers.set(key, b);
    }
    return b;
  }

  private async ingestUpload(frame: VideoFrame, w: number, h: number): Promise<GPUTexture> {
    const fmt = frame.format;
    const vw = frame.visibleRect?.width ?? frame.displayWidth;
    const vh = frame.visibleRect?.height ?? frame.displayHeight;
    const cw = Math.ceil(vw / 2);
    const ch = Math.ceil(vh / 2);
    let kind: number;
    let shapes: [number, number, GPUTextureFormat][];
    if (fmt === 'I420' || fmt === 'I420A') {
      kind = 0;
      shapes = [[vw, vh, 'r8unorm'], [cw, ch, 'r8unorm'], [cw, ch, 'r8unorm']];
    } else if (fmt === 'NV12') {
      kind = 1;
      shapes = [[vw, vh, 'r8unorm'], [cw, ch, 'rg8unorm']];
    } else if (fmt === 'RGBA' || fmt === 'RGBX') {
      kind = 2;
      shapes = [[vw, vh, 'rgba8unorm']];
    } else if (fmt === 'BGRA' || fmt === 'BGRX') {
      kind = 2;
      shapes = [[vw, vh, 'bgra8unorm']];
    } else {
      throw new Error(`no upload path for VideoFrame format ${fmt ?? 'opaque'}`);
    }
    const data = new Uint8Array(frame.allocationSize());
    const layout = await frame.copyTo(data);
    const planes = shapes.map(([pw, ph, pf], i) => {
      const tex = this.stagingTexture(`${pf}:${pw}x${ph}:${i}`, pw, ph, pf);
      this.device.queue.writeTexture({ texture: tex }, data, { offset: layout[i].offset, bytesPerRow: layout[i].stride, rowsPerImage: ph }, [pw, ph]);
      return tex;
    });
    while (planes.length < 3) planes.push(planes[0]);
    if (!this.planesPipeline) {
      const module = this.device.createShaderModule({ code: BLIT_PLANES_WGSL, label: 'blit-planes' });
      this.planesPipeline = this.device.createRenderPipeline({
        label: 'blit-planes',
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: FRAME_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      });
    }
    const cs = frame.colorSpace;
    const bt709 = cs.matrix ? cs.matrix === 'bt709' : vh >= 720;
    const tex = this.alloc(w, h);
    const bind = this.device.createBindGroup({
      layout: this.planesPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: this.viewOf(planes[0]) },
        { binding: 2, resource: this.viewOf(planes[1]) },
        { binding: 3, resource: this.viewOf(planes[2]) },
        { binding: 4, resource: { buffer: this.tapBuffer(vw, vh, w, h) } },
        { binding: 5, resource: { buffer: this.modeBuffer(kind, bt709, cs.fullRange === true) } },
      ],
    });
    this.blitTo(tex, this.planesPipeline, bind);
    return tex;
  }

  private blitTo(tex: GPUTexture, pipeline: GPURenderPipeline, bind: GPUBindGroup): void {
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: this.viewOf(tex), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([enc.finish()]);
    this.ingested++;
  }

  private bindGroupFor(tex: GPUTexture): GPUBindGroup {
    let bg = this.bindGroups.get(tex);
    if (!bg) {
      bg = this.device.createBindGroup({
        layout: this.compositePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.layerBuffer, size: 32 } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: this.viewOf(tex) },
        ],
      });
      this.bindGroups.set(tex, bg);
    }
    return bg;
  }

  /** Draw layers bottom-to-top into `target`. `after` can append commands (copies, readbacks) to the same submit. */
  composite(layers: readonly DrawLayer[], target: GPUTexture, after?: (enc: GPUCommandEncoder) => void): void {
    if (layers.length > MAX_LAYERS) throw new Error(`at most ${MAX_LAYERS} layers per frame`);
    const aspect = target.width / target.height;
    const f = this.layerData;
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i];
      const o = (i * LAYER_STRIDE) / 4;
      f[o] = l.rect[0];
      f[o + 1] = l.rect[1];
      f[o + 2] = l.rect[2];
      f[o + 3] = l.rect[3];
      f[o + 4] = l.opacity;
      f[o + 5] = l.rotation;
      f[o + 6] = aspect;
    }
    if (layers.length > 0) this.device.queue.writeBuffer(this.layerBuffer, 0, f, 0, (layers.length * LAYER_STRIDE) / 4);
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(this.compositePipeline);
    for (let i = 0; i < layers.length; i++) {
      pass.setBindGroup(0, this.bindGroupFor(layers[i].tex), [i * LAYER_STRIDE]);
      pass.draw(6);
    }
    pass.end();
    after?.(enc);
    this.device.queue.submit([enc.finish()]);
    this.composited++;
  }

  /** Copy a texture to CPU memory. Queue-ordered: reads whatever was submitted before this call. */
  async readback(tex: GPUTexture): Promise<PixelBuffer> {
    const stride = Math.ceil((tex.width * 4) / 256) * 256;
    const buf = this.device.createBuffer({ size: stride * tex.height, usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST });
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: stride, rowsPerImage: tex.height }, [tex.width, tex.height]);
    this.device.queue.submit([enc.finish()]);
    try {
      await buf.mapAsync(MapMode.READ);
      const data = new Uint8Array(buf.getMappedRange().slice(0));
      buf.unmap();
      return { data, width: tex.width, height: tex.height, stride, channels: 4 };
    } finally {
      buf.destroy();
    }
  }

  idle(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone();
  }

  /** Free pooled textures (in-use textures are owned by the frame cache). */
  trimPool(): void {
    for (const list of this.pool.values()) {
      for (const t of list) {
        this.textureBytes -= t.width * t.height * 4;
        t.destroy();
      }
    }
    this.pool.clear();
    this.pooledBytes = 0;
    for (const t of this.staging.values()) t.destroy();
    this.staging.clear();
  }

  destroy(): void {
    this.trimPool();
    this.device.destroy();
  }
}
