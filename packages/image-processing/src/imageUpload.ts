/**
 * Technical upload limits and supported image formats.
 *
 * Values in this module are the neutral single source of truth for the
 * browser-side upload validation that every consumer shares. They are
 * deliberately kept in configuration so that they can be adjusted in one place
 * without touching the validation logic. Batch-size limits and user-facing
 * messages are application policy and stay out of this package.
 */

/** MIME types accepted by the shared upload validation. */
export const SUPPORTED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

/** MIME type accepted by the shared upload validation. */
export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number]

/** File extensions accepted by the shared upload validation, lowercase with a leading dot. */
export const SUPPORTED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'] as const

/** Lowercase file extension accepted by the shared upload validation. */
export type SupportedImageExtension = (typeof SUPPORTED_IMAGE_EXTENSIONS)[number]

/** Maximum size of a single uploaded file: 25 MiB. */
export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024

/** Maximum number of pixels in a decoded image: 40 megapixels. */
export const MAX_IMAGE_PIXELS = 40_000_000

/**
 * Check whether a value is a supported image MIME type.
 *
 * Args:
 *   value: MIME type to check. Matching is case-sensitive because the caller
 *     is expected to normalize the value with {@link normalizeMimeType} first.
 *
 * Returns:
 *   `true` when `value` is one of {@link SUPPORTED_IMAGE_MIME_TYPES}.
 */
export function isSupportedImageMimeType(value: string): value is SupportedImageMimeType {
  return (SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a supported image file extension.
 *
 * Args:
 *   value: Extension to check, including the leading dot.
 *
 * Returns:
 *   `true` when `value` is one of {@link SUPPORTED_IMAGE_EXTENSIONS}.
 */
export function isSupportedImageExtension(value: string): value is SupportedImageExtension {
  return (SUPPORTED_IMAGE_EXTENSIONS as readonly string[]).includes(value)
}

/**
 * Normalize a MIME type for comparison.
 *
 * Args:
 *   value: Raw MIME type from a {@link File}.
 *
 * Returns:
 *   The MIME type without surrounding whitespace, converted to lowercase.
 */
export function normalizeMimeType(value: string): string {
  return value.trim().toLowerCase()
}
