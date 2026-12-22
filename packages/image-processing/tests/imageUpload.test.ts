import { describe, expect, it, vi } from 'vitest'

import {
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIME_TYPES,
  isSupportedImageExtension,
  isSupportedImageMimeType,
  normalizeMimeType,
  readImageHeader,
  snapshotFile,
  validateImageFile,
  type ImageDecoder,
} from '../src/index.ts'

/** Encode a 32-bit big-endian unsigned integer as four bytes. */
function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

/** Build a minimal PNG whose IHDR declares the given dimensions. */
function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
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
function jpegBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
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

/** Bytes of a GIF header, used as an unsupported-format fixture. */
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00])

/** Decoder that always reports a 1x1 image. */
const decode1x1: ImageDecoder = () => Promise.resolve({ width: 1, height: 1 })

/** Build a {@link File} from raw bytes. */
function imageFile(name: string, type: string, bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], name, { type })
}

describe('neutral upload configuration', () => {
  it('exposes the supported formats and the default limits', () => {
    expect(SUPPORTED_IMAGE_MIME_TYPES).toEqual(['image/jpeg', 'image/png', 'image/webp'])
    expect(SUPPORTED_IMAGE_EXTENSIONS).toEqual(['.jpg', '.jpeg', '.png', '.webp'])
    expect(MAX_FILE_SIZE_BYTES).toBe(25 * 1024 * 1024)
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000)
  })

  it('checks MIME types, extensions and normalizes MIME types', () => {
    expect(isSupportedImageMimeType('image/png')).toBe(true)
    expect(isSupportedImageMimeType('image/gif')).toBe(false)
    expect(isSupportedImageExtension('.webp')).toBe(true)
    expect(isSupportedImageExtension('.gif')).toBe(false)
    expect(normalizeMimeType('  Image/PNG ')).toBe('image/png')
  })
})

describe('neutral validateImageFile', () => {
  it('returns image metadata without localized text on success', async () => {
    const result = await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(3, 4)), {
      decodeImage: () => Promise.resolve({ width: 640, height: 480 }),
    })

    expect(result).toEqual({
      ok: true,
      width: 640,
      height: 480,
      mimeType: 'image/png',
      size: pngBytes(3, 4).byteLength,
    })
    expect(result).not.toHaveProperty('message')
  })

  it.each([
    ['empty.png', 'image/png', new Uint8Array(0), 'empty_file'],
    ['anim.gif', 'image/gif', GIF_BYTES, 'unsupported_format'],
  ] as const)('reports the neutral code for %s', async (name, type, bytes, code) => {
    const result = await validateImageFile(imageFile(name, type, bytes), {
      decodeImage: decode1x1,
    })

    expect(result).toEqual({ ok: false, code })
  })

  it('carries the size limit that a file exceeded', async () => {
    const result = await validateImageFile(imageFile('big.png', 'image/png', pngBytes(1, 1)), {
      maxFileSizeBytes: 10,
      decodeImage: decode1x1,
    })

    expect(result).toEqual({ ok: false, code: 'file_too_large', maxFileSizeBytes: 10 })
  })

  it('carries the pixel limit that an image exceeded before decoding', async () => {
    const decodeImage = vi.fn(decode1x1)

    const result = await validateImageFile(
      imageFile('bomb.png', 'image/png', pngBytes(4000, 10_001)),
      { maxImagePixels: MAX_IMAGE_PIXELS, decodeImage },
    )

    expect(result).toEqual({
      ok: false,
      code: 'image_too_large',
      maxImagePixels: MAX_IMAGE_PIXELS,
    })
    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('distinguishes an undecodable file from unusable dimensions', async () => {
    const broken = await validateImageFile(imageFile('broken.png', 'image/png', pngBytes(1, 1)), {
      decodeImage: () => Promise.reject(new Error('broken')),
    })
    expect(broken).toEqual({ ok: false, code: 'decode_failed' })

    const unusable = await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)), {
      decodeImage: () => Promise.resolve({ width: 0, height: 10 }),
    })
    expect(unusable).toEqual({ ok: false, code: 'invalid_dimensions' })
  })

  it('does not modify the source file', async () => {
    const bytes = pngBytes(3, 2)
    const file = imageFile('scan.png', 'image/png', bytes)
    const before = new Uint8Array(await file.arrayBuffer())

    await validateImageFile(file, { decodeImage: decode1x1 })

    expect(file.size).toBe(bytes.byteLength)
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(before)
  })
})

describe('neutral readImageHeader', () => {
  it('reads declared dimensions without decoding', async () => {
    await expect(readImageHeader(new Blob([pngBytes(640, 480)]))).resolves.toEqual({
      mimeType: 'image/png',
      width: 640,
      height: 480,
    })
    await expect(readImageHeader(new Blob([jpegBytes(1024, 768)]))).resolves.toEqual({
      mimeType: 'image/jpeg',
      width: 1024,
      height: 768,
    })
  })

  it('returns null for unsupported content', async () => {
    await expect(readImageHeader(new Blob([GIF_BYTES]))).resolves.toBeNull()
  })
})

describe('neutral snapshotFile', () => {
  it('copies the bytes into a distinct in-memory file with the same metadata', async () => {
    const bytes = pngBytes(3, 4)
    const file = new File([bytes], 'scan.png', {
      type: 'image/png',
      lastModified: 1_700_000_000_000,
    })

    const snapshot = await snapshotFile(file)

    expect(snapshot).not.toBe(file)
    expect(snapshot.name).toBe('scan.png')
    expect(snapshot.type).toBe('image/png')
    expect(snapshot.lastModified).toBe(1_700_000_000_000)
    expect(new Uint8Array(await snapshot.arrayBuffer())).toEqual(bytes)
  })

  it('stays readable after the source file can no longer be read', async () => {
    const bytes = pngBytes(1, 1)
    const file = new File([bytes], 'scan.png', { type: 'image/png' })
    const snapshot = await snapshotFile(file)

    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(
      new DOMException('The requested file could not be read', 'NotReadableError'),
    )

    await expect(file.arrayBuffer()).rejects.toBeInstanceOf(DOMException)
    expect(new Uint8Array(await snapshot.arrayBuffer())).toEqual(bytes)
  })
})
