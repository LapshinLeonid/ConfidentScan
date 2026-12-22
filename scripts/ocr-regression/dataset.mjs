// Pre-flight validation of the OCR regression input set.
//
// The scenario must never start a partial OCR run on an inconsistent set, so
// every check of the reference `expected.xlsx` workbook and the `images/`
// directory happens here, before the browser is launched. The module either
// returns a fully loaded dataset or throws a `DatasetValidationError` with a
// stable code and a human-readable message.
//
// Error messages never contain medical values: they only mention file names,
// column names and the offending row numbers.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// `xlsx` (the `xlsx-js-style` fork) is CommonJS; Node ESM exposes it only as the default export.
import XLSX from 'xlsx'

/** File name of the reference workbook inside the test set directory. */
export const EXPECTED_WORKBOOK_NAME = 'expected.xlsx'

/** Name of the directory that holds the source images. */
export const IMAGES_DIRECTORY_NAME = 'images'

/** Header of the `Файл` column, the one that links a row to an image. */
export const FILE_COLUMN = 'Файл'

/** Reference columns, in the exact order required by the format. */
export const EXPECTED_COLUMNS = [
  'Файл',
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
]

/** Image file extensions accepted by the upload flow, lowercase with a dot. */
export const SUPPORTED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp']

/** Human-readable list of the accepted extensions, for error messages. */
const SUPPORTED_EXTENSIONS_LABEL = SUPPORTED_IMAGE_EXTENSIONS.join(', ')

/** Human-readable list of the expected columns, for error messages. */
const EXPECTED_COLUMNS_LABEL = EXPECTED_COLUMNS.map((column) => `'${column}'`).join(', ')

/**
 * Error raised when the input set does not match the reference format.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class DatasetValidationError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'DatasetValidationError'
    this.code = code
  }
}

/**
 * Check whether a path exists and is a regular file.
 *
 * Args:
 *   path: Filesystem path to check.
 *
 * Returns:
 *   `true` when the path points at a regular file.
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Check whether a path exists and is a directory.
 *
 * Args:
 *   path: Filesystem path to check.
 *
 * Returns:
 *   `true` when the path points at a directory.
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Extract the lowercase extension of a file name, including the leading dot.
 *
 * Args:
 *   fileName: File name to inspect.
 *
 * Returns:
 *   The lowercase extension, or `null` when the name has no extension.
 */
function fileExtension(fileName) {
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex <= 0) {
    return null
  }
  return fileName.slice(dotIndex).toLowerCase()
}

/**
 * Check whether a file name carries a supported image extension.
 *
 * Args:
 *   fileName: File name to check.
 *
 * Returns:
 *   `true` when the extension is one of {@link SUPPORTED_IMAGE_EXTENSIONS}.
 */
function hasSupportedExtension(fileName) {
  const extension = fileExtension(fileName)
  return extension !== null && SUPPORTED_IMAGE_EXTENSIONS.includes(extension)
}

/**
 * Normalize a single raw cell value.
 *
 * Args:
 *   value: Raw value produced by SheetJS.
 *
 * Returns:
 *   `null` for an empty cell, otherwise the value unchanged.
 */
function normalizeValue(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  return value
}

/**
 * Build a reference row from a raw grid row.
 *
 * Args:
 *   cells: Raw cell values of the row, header excluded.
 *   rowNumber: One-based Excel row number, used in error messages.
 *
 * Returns:
 *   A row with the file name, its position and the values keyed by column.
 */
function buildRow(cells, rowNumber) {
  const values = {}
  EXPECTED_COLUMNS.forEach((column, index) => {
    values[column] = normalizeValue(cells[index])
  })
  const rawFile = values[FILE_COLUMN]
  const file = rawFile === null ? '' : String(rawFile)
  return { rowNumber, file, values }
}

/**
 * Check that the worksheet header matches the reference columns exactly.
 *
 * Args:
 *   sheetName: Name of the worksheet, used in error messages.
 *   header: Raw header cells of the worksheet.
 *
 * Raises:
 *   DatasetValidationError: When columns are missing, reordered or extra.
 */
function assertColumns(sheetName, header) {
  const found = header.map((cell) => String(cell))
  const matches =
    found.length === EXPECTED_COLUMNS.length &&
    EXPECTED_COLUMNS.every((column, index) => found[index] === column)
  if (matches) {
    return
  }

  const sameSet =
    found.length === EXPECTED_COLUMNS.length &&
    EXPECTED_COLUMNS.every((column) => found.includes(column))
  const message = sameSet
    ? `Порядок колонок листа '${sheetName}' нарушен. Ожидается строго: ${EXPECTED_COLUMNS_LABEL}.`
    : `Колонки листа '${sheetName}' не соответствуют формату. Ожидается строго: ${EXPECTED_COLUMNS_LABEL}. Найдено колонок: ${found.length}.`
  throw new DatasetValidationError('columns_mismatch', message)
}

/**
 * Read and validate the reference workbook.
 *
 * Checks that the file can be parsed, that it has at least one worksheet and
 * that the first worksheet header matches the reference columns in the exact
 * order. The worksheet name does not matter: the first sheet is always used.
 * Returns the data rows without their header.
 *
 * Args:
 *   workbookPath: Path of the `expected.xlsx` file.
 *
 * Returns:
 *   The reference rows, in worksheet order.
 *
 * Raises:
 *   DatasetValidationError: When the workbook is unreadable, empty, has no
 *     worksheet or has a malformed header.
 */
export function readExpectedWorkbook(workbookPath) {
  let container
  let workbook
  try {
    container = readFileSync(workbookPath)
  } catch {
    throw new DatasetValidationError(
      'workbook_unreadable',
      `Не удалось прочитать '${EXPECTED_WORKBOOK_NAME}': файл повреждён или имеет неподдерживаемый формат.`,
    )
  }

  // An `.xlsx` file is a ZIP container; a file without the `PK` signature is
  // corrupt or of a different format and must not be parsed as a spreadsheet.
  const isZip = container.length >= 2 && container[0] === 0x50 && container[1] === 0x4b
  if (!isZip) {
    throw new DatasetValidationError(
      'workbook_unreadable',
      `Не удалось прочитать '${EXPECTED_WORKBOOK_NAME}': файл повреждён или имеет неподдерживаемый формат.`,
    )
  }

  try {
    workbook = XLSX.read(container, { type: 'buffer' })
  } catch {
    throw new DatasetValidationError(
      'workbook_unreadable',
      `Не удалось прочитать '${EXPECTED_WORKBOOK_NAME}': файл повреждён или имеет неподдерживаемый формат.`,
    )
  }

  const sheetName = workbook.SheetNames[0]
  if (sheetName === undefined) {
    throw new DatasetValidationError(
      'workbook_empty',
      `В '${EXPECTED_WORKBOOK_NAME}' нет ни одного листа.`,
    )
  }

  const sheet = workbook.Sheets[sheetName]
  const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false })
  if (grid.length === 0) {
    throw new DatasetValidationError(
      'workbook_empty',
      `Лист '${sheetName}' пуст: отсутствует строка заголовка.`,
    )
  }

  assertColumns(sheetName, grid[0] ?? [])
  return grid.slice(1).map((cells, index) => buildRow(cells, index + 2))
}

/**
 * List the images of the test set, rejecting unsupported extensions.
 *
 * Args:
 *   imagesDir: Path of the `images/` directory.
 *
 * Returns:
 *   The file names of the directory, sorted for a deterministic order.
 *
 * Raises:
 *   DatasetValidationError: When a file has an unsupported extension.
 */
function listImages(imagesDir) {
  const names = []
  for (const entry of readdirSync(imagesDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue
    }
    if (!hasSupportedExtension(entry.name)) {
      throw new DatasetValidationError(
        'unsupported_extension',
        `Неподдерживаемое расширение файла: '${entry.name}'. Допустимы: ${SUPPORTED_EXTENSIONS_LABEL}.`,
      )
    }
    names.push(entry.name)
  }
  return names.sort()
}

/**
 * Return the values that occur more than once, preserving input order.
 *
 * Args:
 *   values: Values to inspect.
 *
 * Returns:
 *   The duplicated values, each listed once.
 */
function findDuplicates(values) {
  const seen = new Set()
  const duplicates = new Set()
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value)
    }
    seen.add(value)
  }
  return [...duplicates]
}

/**
 * Validate the whole input set and load its reference rows.
 *
 * Checks, in order: the data directory, `expected.xlsx`, the `images/`
 * directory, the readable workbook with a first worksheet and the exact
 * column order, a non-empty set of rows, unique `Файл` values, supported image
 * extensions and the two-way match between the reference rows and the images.
 *
 * Args:
 *   dataDir: Test set directory that holds `expected.xlsx` and `images/`.
 *
 * Returns:
 *   The validated dataset with its reference rows and image file names.
 *
 * Raises:
 *   DatasetValidationError: On the first inconsistency found.
 */
export function validateDataset(dataDir) {
  if (!isDirectory(dataDir)) {
    throw new DatasetValidationError(
      'data_dir_missing',
      `Каталог тестового набора не найден: '${dataDir}'.`,
    )
  }

  const workbookPath = join(dataDir, EXPECTED_WORKBOOK_NAME)
  if (!isFile(workbookPath)) {
    throw new DatasetValidationError(
      'expected_workbook_missing',
      `Эталонный файл '${EXPECTED_WORKBOOK_NAME}' не найден в каталоге '${dataDir}'.`,
    )
  }

  const imagesDir = join(dataDir, IMAGES_DIRECTORY_NAME)
  if (!isDirectory(imagesDir)) {
    throw new DatasetValidationError(
      'images_dir_missing',
      `Каталог изображений '${IMAGES_DIRECTORY_NAME}' не найден в каталоге '${dataDir}'.`,
    )
  }

  const rows = readExpectedWorkbook(workbookPath)
  if (rows.length === 0) {
    throw new DatasetValidationError(
      'empty_dataset',
      `Тестовый набор пуст: в '${EXPECTED_WORKBOOK_NAME}' нет строк с данными.`,
    )
  }

  const duplicates = findDuplicates(rows.map((row) => row.file))
  if (duplicates.length > 0) {
    throw new DatasetValidationError(
      'duplicate_file',
      `В колонке '${FILE_COLUMN}' есть повторяющиеся имена файлов: ${duplicates.join(', ')}.`,
    )
  }

  for (const row of rows) {
    if (row.file.trim() === '') {
      throw new DatasetValidationError(
        'empty_file_value',
        `В строке ${row.rowNumber} не заполнена колонка '${FILE_COLUMN}'.`,
      )
    }
    if (!hasSupportedExtension(row.file)) {
      throw new DatasetValidationError(
        'unsupported_extension',
        `Неподдерживаемое расширение файла: '${row.file}'. Допустимы: ${SUPPORTED_EXTENSIONS_LABEL}.`,
      )
    }
  }

  const images = listImages(imagesDir)
  const imageSet = new Set(images)
  const excelSet = new Set(rows.map((row) => row.file))

  const imagesWithoutRows = images.filter((name) => !excelSet.has(name))
  if (imagesWithoutRows.length > 0) {
    throw new DatasetValidationError(
      'image_without_row',
      `Изображения без строки в '${EXPECTED_WORKBOOK_NAME}': ${imagesWithoutRows.join(', ')}.`,
    )
  }

  const rowsWithoutImages = rows.map((row) => row.file).filter((name) => !imageSet.has(name))
  if (rowsWithoutImages.length > 0) {
    throw new DatasetValidationError(
      'file_without_image',
      `Строки '${EXPECTED_WORKBOOK_NAME}' ссылаются на отсутствующие изображения: ${rowsWithoutImages.join(', ')}.`,
    )
  }

  return { dataDir, workbookPath, imagesDir, rows, images }
}
