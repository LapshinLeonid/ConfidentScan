import type { ReaderFileErrorCode } from '../../application/types/ReaderBatch.ts'

/**
 * Localized explanation of every reader rejection code.
 *
 * The reader keeps rejection reasons language-independent in its application
 * model; the presentation layer owns the localized text. The mapping is total,
 * so a new code cannot be added without an explanation for the user.
 */
const FILE_ERROR_MESSAGES: Readonly<Record<ReaderFileErrorCode, string>> = {
  empty_file: 'Файл пуст.',
  unsupported_format: 'Формат не поддерживается. Используйте JPEG, PNG или WebP.',
  file_too_large: 'Файл слишком большой.',
  image_too_large: 'Изображение слишком большое по числу пикселей.',
  decode_failed: 'Не удалось прочитать изображение.',
  invalid_dimensions: 'Изображение имеет некорректные размеры.',
  duplicate_file: 'Такой файл уже добавлен в пачку.',
  batch_limit_exceeded: 'Достигнут предел числа файлов в пачке.',
  unreadable_file: 'Файл не удалось прочитать.',
}

/**
 * Build the user-facing explanation of a reader rejection code.
 *
 * Args:
 *   code: Machine-readable rejection code.
 *
 * Returns:
 *   A Russian sentence describing why the file was rejected.
 */
export function describeFileError(code: ReaderFileErrorCode): string {
  return FILE_ERROR_MESSAGES[code]
}
