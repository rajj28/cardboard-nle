/**
 * Frame-identity barcode used to verify frame accuracy end to end.
 *
 * Synthetic test media (stress/media.ts, rendered by ffmpeg) burns 24 square cells into the top
 * edge of every frame. Composited output and exported files are read back and decoded, so a test
 * can prove that "the pixels on screen are frame N of source S", independent of any timestamps
 * the engine reports about itself.
 *
 *   bits  0..15  frame index in presentation order
 *   bits 16..19  source id
 *   bits 20..23  checksum (rejects black / white / torn frames)
 *
 * Pure TypeScript: shared by the browser engine and the Node harness.
 */
export const BARCODE_CELLS = 24;

export function barcodeChecksum(frame: number, sourceId: number): number {
  const nibbles = (frame & 15) + ((frame >> 4) & 15) + ((frame >> 8) & 15) + ((frame >> 12) & 15);
  return (nibbles + sourceId + 5) & 15;
}

/** Cell geometry in source pixels; the ffmpeg generator uses the same numbers. */
export function barcodeGeometry(sourceWidth: number) {
  const cell = Math.floor(sourceWidth / BARCODE_CELLS);
  const pad = Math.round(cell * 0.15);
  return { cell, pad, box: cell - 2 * pad };
}

export interface BarcodeRead {
  frame: number;
  sourceId: number;
  valid: boolean;
}

/**
 * Decode the barcode of one source frame.
 * `luma(u, v)` returns 0..255 at normalized coordinates of that source frame.
 */
export function readBarcode(
  luma: (u: number, v: number) => number,
  sourceWidth: number,
  sourceHeight: number,
): BarcodeRead {
  const { cell } = barcodeGeometry(sourceWidth);
  const v = cell / 2 / sourceHeight;
  let word = 0;
  for (let i = 0; i < BARCODE_CELLS; i++) {
    const u = (i * cell + cell / 2) / sourceWidth;
    if (luma(u, v) > 127) word |= 1 << i;
  }
  const frame = word & 0xffff;
  const sourceId = (word >> 16) & 15;
  const check = (word >>> 20) & 15;
  return { frame, sourceId, valid: check === barcodeChecksum(frame, sourceId) };
}

export interface PixelBuffer {
  data: Uint8Array;
  width: number;
  height: number;
  /** Bytes per row. */
  stride: number;
  /** 1 = gray, 4 = RGBA/BGRA (channel order is irrelevant for luma). */
  channels: 1 | 4;
}

/** Luma sampler for a layer placed at `rect` (normalized x, y, w, h) inside `px`. 3x3 box average. */
export function layerLuma(px: PixelBuffer, rect: readonly [number, number, number, number]) {
  return (u: number, v: number) => {
    const cx = Math.round((rect[0] + u * rect[2]) * px.width - 0.5);
    const cy = Math.round((rect[1] + v * rect[3]) * px.height - 0.5);
    let sum = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const y = Math.min(px.height - 1, Math.max(0, cy + dy));
      for (let dx = -1; dx <= 1; dx++) {
        const x = Math.min(px.width - 1, Math.max(0, cx + dx));
        const o = y * px.stride + x * px.channels;
        sum += px.channels === 1 ? px.data[o] : (px.data[o] + px.data[o + 1] + px.data[o + 2]) / 3;
      }
    }
    return sum / 9;
  };
}
