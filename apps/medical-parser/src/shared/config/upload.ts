/**
 * Application upload policy and the shared technical image format contract.
 *
 * The technical format checks, supported MIME types and the file-size and
 * pixel limits are owned by the shared `@confidentscan/image-processing` package and
 * re-exported here so the application keeps its existing import surface. The
 * batch-size limit stays application policy: it is a product decision, not a
 * property of a single image.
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

/** Maximum number of files accepted in a single batch. */
export const MAX_BATCH_SIZE = 30
