import type { ImageDecoder } from '@/domain/image/imageValidation.ts'

/** Encode a 32-bit big-endian unsigned integer as four bytes. */
function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

/** Build a minimal PNG whose IHDR declares the given dimensions. */
export function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32be(width),
    ...u32be(height),
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4e,
    0x44,
    0x00,
    0x00,
    0x00,
    0x00,
  ])
}

/** Build a minimal JPEG containing a start-of-frame segment with dimensions. */
export function jpegBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    (height >>> 8) & 0xff,
    height & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x01,
    0x03,
    0x11,
    0x01,
    0xff,
    0xd9,
  ])
}

/** Build a minimal lossless WebP (VP8L) container with the given dimensions. */
export function webpBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  const payload = [
    0x2f,
    bits & 0xff,
    (bits >>> 8) & 0xff,
    (bits >>> 16) & 0xff,
    (bits >>> 24) & 0xff,
  ]
  const riffSize = 4 + 8 + payload.length

  return new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    riffSize & 0xff,
    (riffSize >>> 8) & 0xff,
    (riffSize >>> 16) & 0xff,
    (riffSize >>> 24) & 0xff,
    0x57,
    0x45,
    0x42,
    0x50,
    0x56,
    0x50,
    0x38,
    0x4c,
    payload.length,
    0x00,
    0x00,
    0x00,
    ...payload,
  ])
}

/** Bytes of a GIF header, used as an unsupported-format fixture. */
export const GIF_BYTES = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00,
])

/** Bytes that do not correspond to any supported image format. */
export const UNKNOWN_BYTES = new Uint8Array([1, 2, 3, 4])

/** Build a {@link File} from raw bytes. */
export function imageFile(name: string, type: string, bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], name, { type })
}

/** Decoder that always reports a 1x1 image. */
export const decode1x1: ImageDecoder = () => Promise.resolve({ width: 1, height: 1 })

/** Decoder that reports the given dimensions. */
export function decodeTo(width: number, height: number): ImageDecoder {
  return () => Promise.resolve({ width, height })
}
