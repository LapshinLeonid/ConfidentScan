import { afterEach, describe, expect, it, vi } from 'vitest'

import { readImageHeader } from '@confidentscan/image-processing'
import {
  isSupportedImageExtension,
  isSupportedImageMimeType,
  MAX_BATCH_SIZE,
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  normalizeMimeType,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIME_TYPES,
} from '@/shared/config/upload.ts'
import {
  validateImageFile,
  type ImageDecoder,
  type ImageValidationFailure,
  type ImageValidationOptions,
} from '@/domain/image/imageValidation.ts'

const decode1x1: ImageDecoder = () => Promise.resolve({ width: 1, height: 1 })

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

/**
 * Build a JPEG whose start-of-frame segment is pushed past the header prefix
 * by a chain of maximum-length `COM` padding segments.
 */
function paddedJpegBytes(
  width: number,
  height: number,
  paddingSegments: number,
): Uint8Array<ArrayBuffer> {
  const comment = new Uint8Array(2 + 0xffff)
  comment[0] = 0xff
  comment[1] = 0xfe
  comment[2] = 0xff
  comment[3] = 0xff

  const frame = jpegBytes(width, height)
  const padded = new Uint8Array(2 + paddingSegments * comment.length + (frame.length - 2))
  padded[0] = 0xff
  padded[1] = 0xd8
  for (let index = 0; index < paddingSegments; index += 1) {
    padded.set(comment, 2 + index * comment.length)
  }
  padded.set(frame.subarray(2), 2 + paddingSegments * comment.length)
  return padded
}

/** Build a minimal lossless WebP (VP8L) container with the given dimensions. */
function webpBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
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

const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00])
const BMP_BYTES = new Uint8Array([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00])
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const TIFF_BYTES = new Uint8Array([0x49, 0x49, 0x2a, 0x00])
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
])
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
const UNKNOWN_BYTES = new Uint8Array([1, 2, 3, 4])

function imageFile(name: string, type: string, bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], name, { type })
}

function fileOfSize(size: number, name = 'photo.png', type = 'image/png'): File {
  const bytes = pngBytes(1, 1)
  if (size <= bytes.byteLength) {
    return new File([bytes.subarray(0, size)], name, { type })
  }

  const padded = new Uint8Array(size)
  padded.set(bytes)
  return new File([padded], name, { type })
}

async function expectFailure(
  resultPromise: ReturnType<typeof validateImageFile>,
  code: ImageValidationFailure['code'],
): Promise<ImageValidationFailure> {
  const result = await resultPromise
  expect(result.ok).toBe(false)
  if (result.ok) {
    throw new Error(`Expected validation to fail with ${code}`)
  }

  expect(result.code).toBe(code)
  expect(result.message.length).toBeGreaterThan(0)
  return result
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('upload configuration', () => {
  it('defines the supported MIME types', () => {
    expect(SUPPORTED_IMAGE_MIME_TYPES).toEqual(['image/jpeg', 'image/png', 'image/webp'])
  })

  it('defines the supported extensions', () => {
    expect(SUPPORTED_IMAGE_EXTENSIONS).toEqual(['.jpg', '.jpeg', '.png', '.webp'])
  })

  it('defines the default limits', () => {
    expect(MAX_FILE_SIZE_BYTES).toBe(25 * 1024 * 1024)
    expect(MAX_BATCH_SIZE).toBe(30)
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000)
  })
})

describe('isSupportedImageMimeType', () => {
  it.each(SUPPORTED_IMAGE_MIME_TYPES)('accepts %s', (mimeType) => {
    expect(isSupportedImageMimeType(mimeType)).toBe(true)
  })

  it.each(['image/gif', 'image/bmp', 'image/svg+xml', 'application/pdf', ''])(
    'rejects %s',
    (value) => {
      expect(isSupportedImageMimeType(value)).toBe(false)
    },
  )
})

describe('isSupportedImageExtension', () => {
  it.each(SUPPORTED_IMAGE_EXTENSIONS)('accepts %s', (extension) => {
    expect(isSupportedImageExtension(extension)).toBe(true)
  })

  it.each(['.gif', '.bmp', '.pdf', '.PNG', 'png', ''])('rejects %s', (value) => {
    expect(isSupportedImageExtension(value)).toBe(false)
  })
})

describe('normalizeMimeType', () => {
  it('lowercases and trims the value', () => {
    expect(normalizeMimeType('  Image/PNG ')).toBe('image/png')
  })

  it('keeps an already normalized value', () => {
    expect(normalizeMimeType('image/webp')).toBe('image/webp')
  })
})

describe('readImageHeader', () => {
  it('reads PNG dimensions', async () => {
    await expect(readImageHeader(new Blob([pngBytes(640, 480)]))).resolves.toEqual({
      mimeType: 'image/png',
      width: 640,
      height: 480,
    })
  })

  it('reads JPEG dimensions', async () => {
    await expect(readImageHeader(new Blob([jpegBytes(1024, 768)]))).resolves.toEqual({
      mimeType: 'image/jpeg',
      width: 1024,
      height: 768,
    })
  })

  it('reads JPEG dimensions pushed past the header prefix by padding segments', async () => {
    const bytes = paddedJpegBytes(60000, 60000, 20)

    expect(bytes.byteLength).toBeGreaterThan(1024 * 1024)
    await expect(readImageHeader(new Blob([bytes]))).resolves.toEqual({
      mimeType: 'image/jpeg',
      width: 60000,
      height: 60000,
    })
  })

  it('returns null dimensions when a padded JPEG has no start-of-frame marker', async () => {
    const bytes = paddedJpegBytes(1, 1, 20).subarray(0, 2 + 20 * (2 + 0xffff))

    await expect(readImageHeader(new Blob([bytes]))).resolves.toEqual({
      mimeType: 'image/jpeg',
      width: null,
      height: null,
    })
  })

  it('reads WebP dimensions', async () => {
    await expect(readImageHeader(new Blob([webpBytes(320, 200)]))).resolves.toEqual({
      mimeType: 'image/webp',
      width: 320,
      height: 200,
    })
  })

  it('returns null for unsupported content', async () => {
    await expect(readImageHeader(new Blob([GIF_BYTES]))).resolves.toBeNull()
    await expect(readImageHeader(new Blob([UNKNOWN_BYTES]))).resolves.toBeNull()
  })

  it('returns null dimensions for a truncated PNG', async () => {
    await expect(readImageHeader(new Blob([pngBytes(10, 10).subarray(0, 12)]))).resolves.toEqual({
      mimeType: 'image/png',
      width: null,
      height: null,
    })
  })
})

describe('validateImageFile formats', () => {
  it.each([
    ['scan.jpg', 'image/jpeg', 'image/jpeg', jpegBytes(1, 1)],
    ['scan.jpeg', 'image/jpeg', 'image/jpeg', jpegBytes(1, 1)],
    ['scan.png', 'image/png', 'image/png', pngBytes(1, 1)],
    ['scan.webp', 'image/webp', 'image/webp', webpBytes(1, 1)],
  ] as const)('accepts %s with MIME type %s', async (name, type, expectedMime, bytes) => {
    const decodeImage = vi.fn(decode1x1)

    const result = await validateImageFile(imageFile(name, type, bytes), { decodeImage })

    expect(result).toEqual({
      ok: true,
      width: 1,
      height: 1,
      mimeType: expectedMime,
      size: bytes.byteLength,
    })
    expect(decodeImage).toHaveBeenCalledOnce()
  })

  it('accepts an uppercase extension when the MIME type is empty', async () => {
    const result = await validateImageFile(imageFile('SCAN.PNG', '', pngBytes(2, 3)), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, mimeType: 'image/png' })
  })

  it('accepts a file without an extension when the MIME type is valid', async () => {
    const result = await validateImageFile(imageFile('scan', 'image/png', pngBytes(1, 1)), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, mimeType: 'image/png' })
  })

  it('accepts a file without an extension and without a MIME type', async () => {
    const result = await validateImageFile(imageFile('scan', '', pngBytes(4, 4)), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, mimeType: 'image/png' })
  })

  it('accepts the non-standard image/jpg MIME type', async () => {
    const result = await validateImageFile(imageFile('scan.jpg', 'image/jpg', jpegBytes(1, 1)), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, mimeType: 'image/jpeg' })
  })

  it.each([
    ['document.pdf', 'application/pdf', PDF_BYTES],
    ['animation.gif', 'image/gif', GIF_BYTES],
    ['bitmap.bmp', 'image/bmp', BMP_BYTES],
    ['photo.heic', 'image/heic', HEIC_BYTES],
    ['vector.svg', 'image/svg+xml', SVG_BYTES],
    ['scan.tiff', 'image/tiff', TIFF_BYTES],
  ] as const)('rejects unsupported format %s', async (name, type, bytes) => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile(name, type, bytes), { decodeImage }),
      'unsupported_format',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects an unsupported extension when the MIME type is empty', async () => {
    await expectFailure(
      validateImageFile(imageFile('document.pdf', '', PDF_BYTES)),
      'unsupported_format',
    )
  })

  it('rejects spoofed MIME types even when the extension is supported', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile('fake.png', 'image/gif', pngBytes(1, 1)), { decodeImage }),
      'unsupported_format',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects a GIF renamed to .png with a spoofed image/png MIME type', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile('fake.png', 'image/png', GIF_BYTES), { decodeImage }),
      'unsupported_format',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects a double extension when the MIME type is empty', async () => {
    await expectFailure(
      validateImageFile(imageFile('scan.jpg.exe', '', UNKNOWN_BYTES)),
      'unsupported_format',
    )
  })

  it('rejects content that is not an image even when the MIME type is empty', async () => {
    await expectFailure(
      validateImageFile(imageFile('.jpg', '', UNKNOWN_BYTES)),
      'unsupported_format',
    )
  })
})

describe('validateImageFile size checks', () => {
  it('rejects an empty file before decoding', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile('empty.png', 'image/png', new Uint8Array(0)), { decodeImage }),
      'empty_file',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('accepts a file exactly at the default size limit', async () => {
    const result = await validateImageFile(fileOfSize(MAX_FILE_SIZE_BYTES), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, size: MAX_FILE_SIZE_BYTES })
  })

  it('rejects a file one byte over the default size limit', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(fileOfSize(MAX_FILE_SIZE_BYTES + 1), { decodeImage }),
      'file_too_large',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('respects a custom size limit at its boundary', async () => {
    const options: ImageValidationOptions = { maxFileSizeBytes: 10, decodeImage: decode1x1 }

    await expect(validateImageFile(fileOfSize(10), options)).resolves.toMatchObject({ ok: true })
    await expectFailure(validateImageFile(fileOfSize(11), options), 'file_too_large')
  })
})

describe('validateImageFile decoding', () => {
  it('rejects a file with a valid extension and broken content', async () => {
    const decoder: ImageDecoder = () => Promise.reject(new Error('broken image'))

    await expectFailure(
      validateImageFile(imageFile('broken.png', 'image/png', pngBytes(1, 1)), {
        decodeImage: decoder,
      }),
      'decode_failed',
    )
  })

  it.each([
    { width: 0, height: 10 },
    { width: 10, height: 0 },
    { width: Number.NaN, height: 10 },
    { width: 10, height: Number.POSITIVE_INFINITY },
  ])('rejects invalid decoded dimensions %o', async (dimensions) => {
    const decoder: ImageDecoder = () => Promise.resolve(dimensions)

    await expectFailure(
      validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)), {
        decodeImage: decoder,
      }),
      'decode_failed',
    )
  })

  it('accepts a 1x1 image', async () => {
    const result = await validateImageFile(imageFile('tiny.png', 'image/png', pngBytes(1, 1)), {
      decodeImage: decode1x1,
    })

    expect(result).toMatchObject({ ok: true, width: 1, height: 1 })
  })
})

describe('validateImageFile pixel checks', () => {
  it('accepts an image exactly at the pixel limit', async () => {
    const decoder: ImageDecoder = () => Promise.resolve({ width: 4000, height: 10_000 })

    const result = await validateImageFile(
      imageFile('limit.png', 'image/png', pngBytes(4000, 10_000)),
      { decodeImage: decoder, maxImagePixels: MAX_IMAGE_PIXELS },
    )

    expect(result).toMatchObject({ ok: true, width: 4000, height: 10_000 })
  })

  it('rejects an image one pixel over the pixel limit before decoding', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile('over.png', 'image/png', pngBytes(4000, 10_001)), {
        decodeImage,
        maxImagePixels: MAX_IMAGE_PIXELS,
      }),
      'image_too_large',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects a decompression bomb from the header without decoding', async () => {
    const decodeImage = vi.fn(decode1x1)

    await expectFailure(
      validateImageFile(imageFile('bomb.png', 'image/png', pngBytes(100_000, 100_000)), {
        decodeImage,
      }),
      'image_too_large',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects a JPEG bomb whose dimensions are pushed past the header prefix', async () => {
    const decodeImage = vi.fn(decode1x1)
    const bytes = paddedJpegBytes(60000, 60000, 20)

    await expectFailure(
      validateImageFile(imageFile('bomb.jpg', 'image/jpeg', bytes), { decodeImage }),
      'image_too_large',
    )

    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('rejects a bomb whose decoded size exceeds the limit even if the header lies', async () => {
    const decoder: ImageDecoder = () => Promise.resolve({ width: 100_000, height: 100_000 })

    await expectFailure(
      validateImageFile(imageFile('bomb.png', 'image/png', pngBytes(1, 1)), {
        decodeImage: decoder,
      }),
      'image_too_large',
    )
  })
})

describe('validateImageFile browser decoding', () => {
  it('uses createImageBitmap when it is available', async () => {
    const close = vi.fn()
    const createImageBitmap = vi.fn(() => Promise.resolve({ width: 12, height: 34, close }))
    vi.stubGlobal('createImageBitmap', createImageBitmap)

    const result = await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)))

    expect(result).toMatchObject({ ok: true, width: 12, height: 34 })
    expect(createImageBitmap).toHaveBeenCalledWith(expect.any(File), {
      imageOrientation: 'none',
    })
    expect(close).toHaveBeenCalledOnce()
  })

  it('falls back to HTMLImageElement when createImageBitmap is unavailable', async () => {
    vi.stubGlobal('createImageBitmap', undefined)
    vi.stubGlobal('Image', FakeImage)
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    const result = await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)))

    expect(result).toMatchObject({ ok: true, width: 7, height: 9 })
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })

  it('falls back to HTMLImageElement when createImageBitmap throws', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.reject(new Error('decode failed'))),
    )
    vi.stubGlobal('Image', FakeImage)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    const result = await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)))

    expect(result).toMatchObject({ ok: true, width: 7, height: 9 })
  })

  it('reports decode_failed when both browser decoders fail', async () => {
    vi.stubGlobal('createImageBitmap', undefined)
    vi.stubGlobal('Image', FailingImage)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    await expectFailure(
      validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1))),
      'decode_failed',
    )
  })

  it('reports decode_failed when no browser decoder exists', async () => {
    vi.stubGlobal('createImageBitmap', undefined)
    vi.stubGlobal('Image', undefined)

    await expectFailure(
      validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1))),
      'decode_failed',
    )
  })
})

describe('validateImageFile side effects', () => {
  it('does not modify the source file', async () => {
    const bytes = pngBytes(3, 2)
    const file = imageFile('scan.png', 'image/png', bytes)
    const before = new Uint8Array(await file.arrayBuffer())

    await validateImageFile(file, { decodeImage: decode1x1 })

    expect(file.size).toBe(bytes.byteLength)
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(before)
  })

  it('does not perform network requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await validateImageFile(imageFile('scan.png', 'image/png', pngBytes(1, 1)), {
      decodeImage: decode1x1,
    })

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps messages usable for cyrillic and very long file names', async () => {
    const name = `${'Очень-длинное-имя-'.repeat(50)}.png`
    const result = await validateImageFile(imageFile(name, 'image/png', new Uint8Array(0)))

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('empty_file')
      expect(result.message).not.toContain(name)
      expect(result.message).toContain('пустой')
    }
  })
})

class FakeImage {
  naturalWidth = 7
  naturalHeight = 9
  width = 7
  height = 9
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  protected currentSrc = ''

  set src(value: string) {
    this.currentSrc = value
    queueMicrotask(() => this.onload?.())
  }

  get src(): string {
    return this.currentSrc
  }
}

class FailingImage extends FakeImage {
  override set src(value: string) {
    this.currentSrc = value
    queueMicrotask(() => this.onerror?.())
  }

  override get src(): string {
    return this.currentSrc
  }
}
