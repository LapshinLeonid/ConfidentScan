import { snapshotFile } from '@confidentscan/image-processing'
import type { ImageSource } from '@/domain/image/ImageSource.ts'
import { validateImageFile, type ImageDecoder } from '@/domain/image/imageValidation.ts'
import { normalizeMimeType } from '@/shared/config/upload.ts'
import type { UploadErrorCode } from '@/shared/types/upload.ts'
import { createUniqueId } from '@/shared/utils/id.ts'

/** Options that tune how a single image source is loaded. */
export interface LoadImageSourceOptions {
  /** Maximum accepted file size in bytes. */
  readonly maxFileSizeBytes?: number

  /** Maximum accepted number of decoded pixels. */
  readonly maxImagePixels?: number

  /** Custom decoder used instead of the browser implementation. */
  readonly decodeImage?: ImageDecoder
}

/**
 * Error thrown when a file cannot be turned into an {@link ImageSource}.
 *
 * Carries the stable {@link UploadErrorCode} produced by the validation so
 * that callers can report a precise reason to the user.
 */
export class ImageLoadError extends Error {
  /** Stable reason why the file was rejected. */
  readonly code: UploadErrorCode

  constructor(code: UploadErrorCode, message: string) {
    super(message)
    this.name = 'ImageLoadError'
    this.code = code
  }
}

/**
 * Validate a file and build the {@link ImageSource} that backs a document.
 *
 * The file is checked with the shared validation rules (format, size, decoded
 * dimensions), decoded to obtain the intrinsic `width`/`height`, and the
 * declared MIME type is normalized. The original bytes are copied once into an
 * in-memory snapshot that is stored as the {@link ImageSource.blob}; the image
 * is never re-encoded, resized or otherwise modified, and the same bytes are
 * reused by later stages. Snapshotting decouples the document from the picker's
 * file reference, which is not reliably readable once the picker session ends
 * (see {@link snapshotFile}).
 *
 * Args:
 *   file: File selected or dropped by the user.
 *   options: Optional limit overrides and a custom decoder.
 *
 * Returns:
 *   A new {@link ImageSource} with a unique `id`.
 *
 * Raises:
 *   ImageLoadError: When the file fails validation or cannot be decoded. The
 *     error carries the {@link UploadErrorCode} and a user-facing message.
 */
export async function loadImageSource(
  file: File,
  options: LoadImageSourceOptions = {},
): Promise<ImageSource> {
  const result = await validateImageFile(file, {
    maxFileSizeBytes: options.maxFileSizeBytes,
    maxImagePixels: options.maxImagePixels,
    decodeImage: options.decodeImage,
  })

  if (!result.ok) {
    throw new ImageLoadError(result.code, result.message)
  }

  const blob = await snapshotFile(file)

  return {
    id: createUniqueId(),
    name: file.name,
    blob,
    width: result.width,
    height: result.height,
    mimeType: normalizeMimeType(result.mimeType),
  }
}
