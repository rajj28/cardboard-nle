/**
 * WebGPU bit flags (values from the WebGPU spec). TypeScript's DOM lib ships the GPU interfaces
 * but not these namespace objects, so they are defined here instead of relying on globals.
 */
export const BufferUsage = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
} as const;

export const TextureUsage = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  RENDER_ATTACHMENT: 0x10,
} as const;

export const ShaderStage = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
} as const;

export const MapMode = {
  READ: 0x0001,
} as const;

export function webgpuContext(canvas: OffscreenCanvas): GPUCanvasContext {
  const ctx = canvas.getContext('webgpu') as GPUCanvasContext | null;
  if (!ctx) throw new Error('OffscreenCanvas.getContext("webgpu") returned null');
  return ctx;
}
