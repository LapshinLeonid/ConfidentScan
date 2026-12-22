/**
 * Error codes that can be produced while accepting a batch of files.
 *
 * Declared as a constant tuple so that the matching union type can be derived
 * from it and the available codes can also be inspected at runtime.
 */
export const UPLOAD_ERROR_CODES = [
  'unsupported_format',
  'file_too_large',
  'image_too_large',
  'empty_file',
  'decode_failed',
  'duplicate_file',
  'batch_limit_exceeded',
  'unknown_error',
] as const

/** Code describing why an individual file was rejected during upload. */
export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number]

/** A file that was rejected while accepting a batch. */
export interface RejectedFile {
  /** Name of the rejected file as provided by the user. */
  readonly fileName: string

  /** Machine-readable reason for the rejection. */
  readonly errorCode: UploadErrorCode

  /** Human-readable explanation shown to the user. */
  readonly reason: string
}

/**
 * Check whether a value is a known upload error code.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link UPLOAD_ERROR_CODES}.
 */
export function isUploadErrorCode(value: unknown): value is UploadErrorCode {
  return typeof value === 'string' && (UPLOAD_ERROR_CODES as readonly string[]).includes(value)
}
