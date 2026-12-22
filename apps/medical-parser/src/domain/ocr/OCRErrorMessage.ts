import type { OCRError, OCRErrorCode } from '@confidentscan/ocr-core'

/**
 * Human-readable descriptions of the OCR error codes.
 *
 * The descriptions are keyed by {@link OCRErrorCode} so the interface can
 * translate a machine-readable failure into a message that is meaningful to the
 * user, without depending on the wording produced by a concrete engine. They
 * are intentionally independent of a concrete engine for the same reason the
 * codes are.
 */
export const OCR_ERROR_MESSAGES: Record<OCRErrorCode, string> = {
  initialization_failed:
    'Не удалось подготовить движок распознавания. Попробуйте запустить обработку ещё раз.',
  recognition_failed: 'Не удалось распознать текст на этом изображении.',
  unsupported_image: 'Это изображение не поддерживается или повреждено.',
  aborted: 'Распознавание было прервано.',
  unknown_error: 'Во время распознавания произошла неизвестная ошибка.',
}

/**
 * Build a human-readable message for an OCR failure.
 *
 * The message is derived from the machine-readable code, so the interface
 * always shows a stable, understandable description no matter which engine
 * produced the failure. The technical detail reported by the engine is appended
 * only for the `unknown_error` code, where the code alone does not explain what
 * happened; for the remaining codes the detail is already implied by the code.
 *
 * Args:
 *   error: Structured OCR failure to describe.
 *
 * Returns:
 *   A human-readable sentence describing the failure.
 */
export function describeOCRError(error: OCRError): string {
  const message = OCR_ERROR_MESSAGES[error.code]
  const detail = error.message.trim()

  if (error.code === 'unknown_error' && detail.length > 0) {
    return `${message} (${detail})`
  }

  return message
}
