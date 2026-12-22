import type { SupportedImageMimeType } from './imageUpload.ts'

/**
 * Result of inspecting the header of an image file.
 *
 * The header is parsed from the leading bytes of the file without decoding the
 * image, so the dimensions can be checked before an expensive (or hostile)
 * decode is attempted. Dimensions are `null` when the format is recognised but
 * the header is truncated or uses a layout this parser does not understand.
 */
export interface ImageHeader {
  /** Supported format detected from the file magic bytes. */
  readonly mimeType: SupportedImageMimeType

  /** Width declared in the header, in pixels, or `null` if unknown. */
  readonly width: number | null

  /** Height declared in the header, in pixels, or `null` if unknown. */
  readonly height: number | null
}

/**
 * Maximum number of leading bytes read when parsing an image header.
 *
 * Reading a bounded prefix keeps the pre-decode check cheap even for large
 * files. PNG and WebP store their dimensions at a fixed offset, so the first
 * megabyte is more than enough. JPEG is handled separately: its dimensions can
 * be pushed past this prefix by padding segments, so its segment chain is
 * walked incrementally until the start-of-frame marker or the end of file.
 */
const HEADER_PREFIX_BYTES = 1024 * 1024

/** Number of bytes read per chunk while walking the JPEG segment chain. */
const JPEG_SCAN_CHUNK_BYTES = 1024 * 1024

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/**
 * Detect the image format and read the declared dimensions from the header.
 *
 * Only the bytes needed to locate the declared dimensions are read: PNG and
 * WebP dimensions come from the leading bytes, while the JPEG segment chain is
 * walked incrementally. The source blob is never modified and no decoding is
 * performed.
 *
 * Args:
 *   file: File or blob to inspect.
 *
 * Returns:
 *   An {@link ImageHeader} when the content matches a supported format, or
 *   `null` when the magic bytes do not correspond to JPEG, PNG or WebP.
 */
export async function readImageHeader(file: Blob): Promise<ImageHeader | null> {
  const prefixLength = Math.min(file.size, HEADER_PREFIX_BYTES)
  const prefixBuffer = await file.slice(0, prefixLength).arrayBuffer()
  const prefix = new Uint8Array(prefixBuffer)

  const mimeType = sniffImageFormat(prefix)
  if (mimeType === null) {
    return null
  }

  const dimensions =
    mimeType === 'image/jpeg'
      ? await readJpegDimensions(file)
      : readDeclaredDimensions(mimeType, prefix, new DataView(prefixBuffer))
  return { mimeType, width: dimensions?.width ?? null, height: dimensions?.height ?? null }
}

/** Detect a supported image format from the leading magic bytes. */
function sniffImageFormat(bytes: Uint8Array): SupportedImageMimeType | null {
  if (startsWithPngSignature(bytes)) {
    return 'image/png'
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  if (bytes.length >= 12 && matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    return 'image/webp'
  }

  return null
}

/** Read the dimensions declared in the header for the detected format. */
function readDeclaredDimensions(
  mimeType: Exclude<SupportedImageMimeType, 'image/jpeg'>,
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  switch (mimeType) {
    case 'image/png':
      return readPngDimensions(bytes, view)
    case 'image/webp':
      return readWebpDimensions(bytes, view)
  }
}

/** Read dimensions from a PNG IHDR chunk. */
function readPngDimensions(
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  if (bytes.length < 24 || !matchesAscii(bytes, 12, 'IHDR')) {
    return null
  }

  return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
}

/** Start-of-frame markers that carry the JPEG frame dimensions. */
function isJpegStartOfFrame(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

/**
 * Walk the JPEG segment chain until a start-of-frame marker with dimensions is
 * found.
 *
 * The chain is read incrementally in {@link JPEG_SCAN_CHUNK_BYTES} chunks so
 * the whole file is never held in memory. Unlike the PNG/WebP parsers this scan
 * is not limited to {@link HEADER_PREFIX_BYTES}: a JPEG can push its
 * start-of-frame marker past the first megabyte with padding (`COM`/`APPn`)
 * segments, which would otherwise let the declared dimensions escape the
 * pre-decode pixel check.
 *
 * Args:
 *   file: JPEG blob to inspect.
 *
 * Returns:
 *   The declared dimensions, or `null` when no start-of-frame marker is found
 *   before the end of file.
 */
async function readJpegDimensions(file: Blob): Promise<{ width: number; height: number } | null> {
  let windowStart = 0
  let window = new Uint8Array(0)
  let reachedEof = false

  /** Grow the window until it covers `end` bytes or the file ends. */
  const ensureAvailable = async (end: number): Promise<void> => {
    while (!reachedEof && windowStart + window.length < end) {
      const chunkStart = windowStart + window.length
      const chunk = new Uint8Array(
        await file.slice(chunkStart, chunkStart + JPEG_SCAN_CHUNK_BYTES).arrayBuffer(),
      )
      if (chunk.length === 0) {
        reachedEof = true
        break
      }

      const merged = new Uint8Array(window.length + chunk.length)
      merged.set(window)
      merged.set(chunk, window.length)
      window = merged
    }
  }

  /** Drop already-scanned bytes to keep the window bounded. */
  const discardBefore = (offset: number): void => {
    if (offset > windowStart) {
      window = window.subarray(offset - windowStart)
      windowStart = offset
    }
  }

  const byteAt = (offset: number): number => window[offset - windowStart] ?? 0

  let offset = 2
  while (offset + 4 <= file.size) {
    discardBefore(offset)
    await ensureAvailable(offset + 4)
    if (windowStart + window.length < offset + 4) {
      return null
    }

    if (byteAt(offset) !== 0xff) {
      offset += 1
      continue
    }

    const marker = byteAt(offset + 1)
    if (marker === 0xff || marker === 0x00) {
      offset += 1
      continue
    }

    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2
      continue
    }

    const segmentLength = (byteAt(offset + 2) << 8) | byteAt(offset + 3)
    if (segmentLength < 2) {
      return null
    }

    if (isJpegStartOfFrame(marker)) {
      await ensureAvailable(offset + 9)
      if (windowStart + window.length < offset + 9) {
        return null
      }

      return {
        width: (byteAt(offset + 7) << 8) | byteAt(offset + 8),
        height: (byteAt(offset + 5) << 8) | byteAt(offset + 6),
      }
    }

    offset += 2 + segmentLength
  }

  return null
}

/** Read dimensions from a WebP container (VP8, VP8L or VP8X chunk). */
function readWebpDimensions(
  bytes: Uint8Array,
  view: DataView,
): { width: number; height: number } | null {
  if (bytes.length < 20) {
    return null
  }

  if (matchesAscii(bytes, 12, 'VP8 ')) {
    if (bytes.length < 30) {
      return null
    }

    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    }
  }

  if (matchesAscii(bytes, 12, 'VP8L')) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) {
      return null
    }

    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }

  if (matchesAscii(bytes, 12, 'VP8X')) {
    if (bytes.length < 30) {
      return null
    }

    return { width: readUint24Le(bytes, 24) + 1, height: readUint24Le(bytes, 27) + 1 }
  }

  return null
}

function readUint24Le(bytes: Uint8Array, offset: number): number {
  const first = bytes[offset] ?? 0
  const second = bytes[offset + 1] ?? 0
  const third = bytes[offset + 2] ?? 0
  return first | (second << 8) | (third << 16)
}

function startsWithPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) {
    return false
  }

  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) {
    return false
  }

  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) {
      return false
    }
  }

  return true
}
