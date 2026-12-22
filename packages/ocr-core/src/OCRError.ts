/**
 * Error codes that can be produced by an OCR engine.
 *
 * Declared as a constant tuple so that the matching union type can be derived
 * from it and the available codes can also be inspected at runtime. The codes
 * are intentionally independent of a concrete engine so that alternative OCR
 * implementations can report the same failures.
 */
export const OCR_ERROR_CODES = [
  'initialization_failed',
  'recognition_failed',
  'unsupported_image',
  'aborted',
  'unknown_error',
] as const

/** Code describing why an OCR run failed. */
export type OCRErrorCode = (typeof OCR_ERROR_CODES)[number]

/**
 * Structured OCR failure reported by an engine.
 *
 * The code is the machine-readable reason; the message is a human-readable
 * explanation suitable for logging or for the user. This mirrors the shape of
 * the upload-stage `RejectedFile`.
 */
export interface OCRError {
  /** Machine-readable reason for the failure. */
  readonly code: OCRErrorCode

  /** Human-readable explanation of the failure. */
  readonly message: string
}

/**
 * Check whether a value is a known OCR error code.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link OCR_ERROR_CODES}.
 */
export function isOCRErrorCode(value: unknown): value is OCRErrorCode {
  return typeof value === 'string' && (OCR_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a well-formed {@link OCRError}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries a known code and a string message.
 */
export function isOCRError(value: unknown): value is OCRError {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as { readonly code?: unknown; readonly message?: unknown }

  return isOCRErrorCode(candidate.code) && typeof candidate.message === 'string'
}
