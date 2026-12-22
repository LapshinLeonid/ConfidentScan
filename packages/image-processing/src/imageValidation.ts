import {
  isSupportedImageExtension,
  isSupportedImageMimeType,
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  normalizeMimeType,
  type SupportedImageMimeType,
} from './imageUpload.ts'
import { readImageHeader } from './imageHeader.ts'

/** Intrinsic dimensions reported by an image decoder. */
export interface DecodedImageDimensions {
  /** Width reported by the decoder, in pixels. */
  readonly width: number

  /** Height reported by the decoder, in pixels. */
  readonly height: number
}

/**
 * Decode an image and return its intrinsic dimensions.
 *
 * The decoder reads the image from memory and must not modify the source blob
 * or perform network requests.
 */
export type ImageDecoder = (file: Blob) => Promise<DecodedImageDimensions>

/** Options that override the defaults from the upload configuration. */
export interface ImageValidationOptions {
  /** Maximum accepted file size in bytes. */
  readonly maxFileSizeBytes?: number

  /** Maximum accepted number of decoded pixels. */
  readonly maxImagePixels?: number

  /**
   * Custom decoder used instead of the browser implementation.
   *
   * Primarily useful in tests and non-browser environments; production code
   * should rely on the default browser decoder.
   */
  readonly decodeImage?: ImageDecoder
}

/**
 * Stable reason why a file was rejected by the neutral validation.
 *
 * The codes are technical and language-independent: a consumer adapts them to
 * its own error taxonomy and user-facing messages. The codes cover the neutral
 * checks only; batch limits, duplicate detection and other application policy
 * are layered on top by the consumer.
 */
export type ImageValidationErrorCode =
  | 'empty_file'
  | 'unsupported_format'
  | 'file_too_large'
  | 'image_too_large'
  | 'decode_failed'
  | 'invalid_dimensions'

/** A file that passed all upload checks. */
export interface ImageValidationSuccess {
  readonly ok: true

  /** Intrinsic width of the decoded image, in pixels. */
  readonly width: number

  /** Intrinsic height of the decoded image, in pixels. */
  readonly height: number

  /** Supported MIME type detected from the image content (magic bytes). */
  readonly mimeType: SupportedImageMimeType

  /** Original file size in bytes. */
  readonly size: number
}

/**
 * A file that was rejected by the neutral validation.
 *
 * The failure carries a stable {@link ImageValidationErrorCode} and, where the
 * reason depends on a limit, the limit value that produced it, so a consumer
 * can build a precise, localized message without re-deriving the policy.
 */
export interface ImageValidationFailure {
  readonly ok: false

  /** Stable technical reason why the file was rejected. */
  readonly code: ImageValidationErrorCode

  /** Size limit in bytes that was exceeded, for `file_too_large`. */
  readonly maxFileSizeBytes?: number

  /** Pixel limit that was exceeded, for `image_too_large`. */
  readonly maxImagePixels?: number
}

/** Result of validating a single image file. */
export type ImageValidationResult = ImageValidationSuccess | ImageValidationFailure

const NON_STANDARD_JPEG_MIME_TYPE = 'image/jpg'

/**
 * Validate an uploaded image before it is accepted by a consumer.
 *
 * Checks run in a fixed order: empty file, declared format (MIME type and, when
 * the MIME type is empty, the extension), file size, content format from the
 * magic bytes, declared pixel count from the header, successful decoding and
 * decoded pixel count.
 *
 * Format detection does not trust the declared MIME type or extension: the
 * content is sniffed from the magic bytes, so a GIF or BMP renamed to `.png`
 * with `type: image/png` is rejected. The header dimensions are read before any
 * decoding so a decompression bomb is rejected without allocating its bitmap,
 * and a successful decode is still required so a renamed or corrupted file is
 * rejected.
 *
 * Returned dimensions are the intrinsic dimensions reported by the decoder.
 * The validator does not apply EXIF orientation, rotate, resize or modify the
 * source file. The result carries no localized text: the caller adapts the
 * {@link ImageValidationFailure.code} and limit data to its own messages.
 *
 * Args:
 *   file: File selected or dropped by the user.
 *   options: Optional limit overrides and a custom decoder.
 *
 * Returns:
 *   A discriminated union with `ok: true` and image metadata, or `ok: false`
 *   with a stable technical code and, where relevant, the limit data.
 */
export async function validateImageFile(
  file: File,
  options: ImageValidationOptions = {},
): Promise<ImageValidationResult> {
  const maxFileSizeBytes = options.maxFileSizeBytes ?? MAX_FILE_SIZE_BYTES
  const maxImagePixels = options.maxImagePixels ?? MAX_IMAGE_PIXELS

  if (file.size <= 0) {
    return { ok: false, code: 'empty_file' }
  }

  if (!hasSupportedDeclaredFormat(file)) {
    return { ok: false, code: 'unsupported_format' }
  }

  if (file.size > maxFileSizeBytes) {
    return { ok: false, code: 'file_too_large', maxFileSizeBytes }
  }

  const header = await readImageHeader(file)
  if (header === null) {
    return { ok: false, code: 'unsupported_format' }
  }

  if (header.width !== null && header.height !== null) {
    const declaredPixels = header.width * header.height
    if (!Number.isFinite(declaredPixels) || declaredPixels > maxImagePixels) {
      return { ok: false, code: 'image_too_large', maxImagePixels }
    }
  }

  const decodeImage = options.decodeImage ?? decodeImageDimensions
  let dimensions: DecodedImageDimensions
  try {
    dimensions = await decodeImage(file)
  } catch {
    return { ok: false, code: 'decode_failed' }
  }

  if (!isValidDimension(dimensions.width) || !isValidDimension(dimensions.height)) {
    return { ok: false, code: 'invalid_dimensions' }
  }

  const pixelCount = dimensions.width * dimensions.height
  if (!Number.isFinite(pixelCount) || pixelCount > maxImagePixels) {
    return { ok: false, code: 'image_too_large', maxImagePixels }
  }

  return {
    ok: true,
    width: dimensions.width,
    height: dimensions.height,
    mimeType: header.mimeType,
    size: file.size,
  }
}

/**
 * Check whether the declared format of a file is allowed.
 *
 * A non-empty, unsupported MIME type is rejected even when the extension looks
 * valid, because a MIME type can be spoofed. When the MIME type is empty, the
 * extension is checked instead; a file without an extension is allowed through
 * and decided by the content sniff.
 */
function hasSupportedDeclaredFormat(file: File): boolean {
  const mimeType = normalizeMimeType(file.type)

  if (isSupportedImageMimeType(mimeType)) {
    return true
  }

  if (mimeType === NON_STANDARD_JPEG_MIME_TYPE) {
    return true
  }

  if (mimeType !== '') {
    return false
  }

  const extension = getFileExtension(file.name)
  if (extension === null) {
    return true
  }

  return isSupportedImageExtension(extension)
}

/**
 * Extract the lowercase extension including the leading dot.
 *
 * Returns `null` for names without an extension and for dotfiles such as
 * `.jpg`, where the leading dot is not considered a separator.
 */
function getFileExtension(fileName: string): string | null {
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex <= 0) {
    return null
  }

  return fileName.slice(dotIndex).toLowerCase()
}

function isValidDimension(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

/**
 * Decode an image in the browser using `createImageBitmap` with an
 * `HTMLImageElement` fallback.
 *
 * Both paths read only the in-memory blob. Rejected promises are converted to
 * `decode_failed` by {@link validateImageFile}.
 */
async function decodeImageDimensions(file: Blob): Promise<DecodedImageDimensions> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      // `imageOrientation: 'none'` keeps the decoded dimensions in the raw
      // pixel space of the file, which is the coordinate space the OCR engine
      // reports its blocks in (see the docstring of `validateImageFile`).
      // Applying EXIF orientation here would swap `width`/`height` for rotated
      // photos and desynchronise the document dimensions from the block
      // coordinates. The browser flags `'none'` as deprecated, but it is the
      // only option that preserves this contract.
      const bitmap = await globalThis.createImageBitmap(file, { imageOrientation: 'none' })
      try {
        return { width: bitmap.width, height: bitmap.height }
      } finally {
        bitmap.close()
      }
    } catch {
      // Some environments expose `createImageBitmap` but cannot decode every
      // supported format. Try the HTML image element before giving up.
    }
  }

  return decodeWithHtmlImageElement(file)
}

/** Decode an image through an `HTMLImageElement` and an object URL. */
function decodeWithHtmlImageElement(file: Blob): Promise<DecodedImageDimensions> {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.Image !== 'function' || typeof globalThis.URL === 'undefined') {
      reject(new Error('Image decoding is not available in this environment'))
      return
    }

    const objectUrl = globalThis.URL.createObjectURL(file)
    const image = new globalThis.Image()

    const cleanup = (): void => {
      image.onload = null
      image.onerror = null
      globalThis.URL.revokeObjectURL(objectUrl)
    }

    image.onload = (): void => {
      const width = image.naturalWidth > 0 ? image.naturalWidth : image.width
      const height = image.naturalHeight > 0 ? image.naturalHeight : image.height
      cleanup()
      resolve({ width, height })
    }

    image.onerror = (): void => {
      cleanup()
      reject(new Error('The image could not be decoded'))
    }

    image.src = objectUrl
  })
}
