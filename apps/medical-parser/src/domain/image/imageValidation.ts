import {
  validateImageFile as validateImageFileNeutral,
  type ImageValidationErrorCode,
  type ImageValidationFailure as NeutralImageValidationFailure,
  type ImageValidationOptions,
  type ImageValidationSuccess,
} from '@confidentscan/image-processing'
import type { UploadErrorCode } from '@/shared/types/upload.ts'

export type {
  DecodedImageDimensions,
  ImageDecoder,
  ImageValidationOptions,
  ImageValidationSuccess,
} from '@confidentscan/image-processing'

/** A file that was rejected by the upload validation. */
export interface ImageValidationFailure {
  readonly ok: false

  /** Stable error code suitable for UI and tests. */
  readonly code: UploadErrorCode

  /** Human-readable explanation in Russian, suitable for the user. */
  readonly message: string
}

/** Result of validating a single image file. */
export type ImageValidationResult = ImageValidationSuccess | ImageValidationFailure

/**
 * Map a neutral validation code to the application error code.
 *
 * The technical validation distinguishes an undecodable file from one whose
 * decoded dimensions are unusable; the application reports both to the user as
 * a single `decode_failed` code, as it always has.
 */
const ERROR_CODE_BY_VALIDATION_CODE: Record<ImageValidationErrorCode, UploadErrorCode> = {
  empty_file: 'empty_file',
  unsupported_format: 'unsupported_format',
  file_too_large: 'file_too_large',
  image_too_large: 'image_too_large',
  decode_failed: 'decode_failed',
  invalid_dimensions: 'decode_failed',
}

/**
 * Validate an uploaded image before creating a document.
 *
 * The technical checks (declared format, size, magic-byte sniff, header
 * dimensions and decoding) run in the shared `@confidentscan/image-processing`
 * package; this adapter keeps the Medical Parser contract by translating the
 * neutral technical result back to the application {@link UploadErrorCode} and
 * the existing Russian user-facing messages. No rule or message changes.
 *
 * Args:
 *   file: File selected or dropped by the user.
 *   options: Optional limit overrides and a custom decoder.
 *
 * Returns:
 *   A discriminated union with `ok: true` and image metadata, or `ok: false`
 *   with a stable error code and a user-facing message.
 */
export async function validateImageFile(
  file: File,
  options: ImageValidationOptions = {},
): Promise<ImageValidationResult> {
  const result = await validateImageFileNeutral(file, options)
  if (result.ok) {
    return result
  }

  return {
    ok: false,
    code: ERROR_CODE_BY_VALIDATION_CODE[result.code],
    message: messageForFailure(result),
  }
}

/** Build the Russian user-facing message for a neutral validation failure. */
function messageForFailure(failure: NeutralImageValidationFailure): string {
  switch (failure.code) {
    case 'empty_file':
      return 'Файл пустой. Выберите другое изображение.'
    case 'unsupported_format':
      return 'Неподдерживаемый формат файла. Допустимы изображения JPEG, PNG и WebP.'
    case 'file_too_large':
      return `Файл больше ${formatMegabytes(failure.maxFileSizeBytes ?? 0)} МиБ. Выберите файл меньшего размера.`
    case 'image_too_large':
      return `Слишком большое изображение. Максимальное разрешение — ${formatMegapixels(failure.maxImagePixels ?? 0)} Мпикс.`
    case 'decode_failed':
      return 'Не удалось прочитать изображение. Возможно, файл повреждён.'
    case 'invalid_dimensions':
      return 'Не удалось определить размеры изображения. Возможно, файл повреждён.'
  }
}

function formatMegabytes(bytes: number): string {
  return formatNumber(bytes / (1024 * 1024))
}

function formatMegapixels(pixels: number): string {
  return formatNumber(pixels / 1_000_000)
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}
