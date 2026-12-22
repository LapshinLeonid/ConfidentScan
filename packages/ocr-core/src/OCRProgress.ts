/**
 * Engine-agnostic phases of an OCR run.
 *
 * The statuses describe the logical stages a recognition run goes through
 * (loading the engine and its language data, then recognizing the image) so
 * that the UI can render progress without depending on the internal status
 * strings of a concrete engine such as Tesseract.js.
 *
 * Declared as a constant tuple so that the matching union type can be derived
 * from it and the available statuses can also be inspected at runtime.
 */
export const OCR_PROGRESS_STATUSES = ['initializing', 'recognizing'] as const

/** Engine-agnostic phase of an OCR run. */
export type OCRProgressStatus = (typeof OCR_PROGRESS_STATUSES)[number]

/**
 * Progress of a single OCR run.
 *
 * `progress` is a normalized fraction in the closed range from `0` to `1`,
 * where `0` means the run has just started and `1` means it has finished.
 */
export interface OCRProgress {
  /** Current phase of the OCR run. */
  readonly status: OCRProgressStatus

  /** Completed fraction of the run in the range from 0 to 1. */
  readonly progress: number
}

/** Callback invoked by an OCR engine whenever the progress of a run changes. */
export type OCRProgressCallback = (progress: OCRProgress) => void

/**
 * Check whether a value is a known OCR progress status.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link OCR_PROGRESS_STATUSES}.
 */
export function isOCRProgressStatus(value: unknown): value is OCRProgressStatus {
  return typeof value === 'string' && (OCR_PROGRESS_STATUSES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a well-formed {@link OCRProgress}.
 *
 * A value is accepted only when its status is known and its `progress` field is
 * a finite number inside the closed range from `0` to `1`.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a valid progress object.
 */
export function isOCRProgress(value: unknown): value is OCRProgress {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as { readonly status?: unknown; readonly progress?: unknown }

  return (
    isOCRProgressStatus(candidate.status) &&
    typeof candidate.progress === 'number' &&
    Number.isFinite(candidate.progress) &&
    candidate.progress >= 0 &&
    candidate.progress <= 1
  )
}

/**
 * Create an {@link OCRProgress} value, clamping the fraction to `0..1`.
 *
 * Args:
 *   status: Phase of the OCR run.
 *   progress: Completed fraction of the run; values outside `0..1` are clamped.
 *
 * Returns:
 *   A frozen progress object with a normalized fraction.
 *
 * Raises:
 *   TypeError: If `status` is not a known status or `progress` is not finite.
 */
export function createOCRProgress(status: OCRProgressStatus, progress: number): OCRProgress {
  if (!isOCRProgressStatus(status)) {
    throw new TypeError(`Unknown OCR progress status: ${String(status)}`)
  }

  if (typeof progress !== 'number' || !Number.isFinite(progress)) {
    throw new TypeError(`OCR progress must be a finite number, received: ${String(progress)}`)
  }

  return Object.freeze({ status, progress: Math.min(1, Math.max(0, progress)) })
}
