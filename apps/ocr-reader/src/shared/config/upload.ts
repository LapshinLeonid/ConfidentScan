/**
 * Reader upload policy and the shared technical image format contract.
 *
 * The technical format checks, supported MIME types and the file-size and
 * pixel limits are owned by the shared `@confidentscan/image-processing` package and
 * re-exported here so the reader has a single configuration surface. The
 * batch-size limit is reader policy: it is a product decision about how many
 * images one batch accepts, not a property of a single image.
 */
export {
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIME_TYPES,
  isSupportedImageExtension,
  isSupportedImageMimeType,
  normalizeMimeType,
  type SupportedImageExtension,
  type SupportedImageMimeType,
} from '@confidentscan/image-processing'

/** Maximum number of files accepted in a single reader batch. */
export const MAX_BATCH_SIZE = 30
