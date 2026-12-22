// Result stage of the OCR regression scenario.
//
// After the browser stage has uploaded the whole batch and waited for the
// application to finish processing it, this module owns the artifact side of
// the scenario: it isolates every run in its own report directory, derives the
// `actual-YYYYMMDD-HHMMSS.xlsx` name of the downloaded workbook and validates
// that workbook before it is ever compared with the reference.
//
// The module is deliberately free of Playwright: the browser stage saves the
// downloaded file, and this module only reads it back. The downloaded file is
// never modified — validation opens it read-only and only inspects its
// structure.
//
// All diagnostics mention sheet names, column names, file names and row counts
// only. They never contain recognised medical values.

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

// `xlsx` (the `xlsx-js-style` fork) is CommonJS; Node ESM exposes it only as the default export.
import XLSX from 'xlsx'

/**
 * Name of the single worksheet the application writes into the export
 * workbook. It must match the sheet produced by the application export.
 */
export const EXCEL_SHEET_NAME = 'Результаты'

/**
 * Output columns the application must write, in the exact order required by
 * the export contract.
 */
export const RESULT_COLUMNS = [
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
]

/** Prefix of the per-run report directory inside the report root. */
export const RUN_DIRECTORY_PREFIX = 'run-'

/** Prefix of the downloaded workbook inside a per-run report directory. */
export const ACTUAL_WORKBOOK_PREFIX = 'actual-'

/** Extension of the downloaded workbook. */
export const WORKBOOK_EXTENSION = '.xlsx'

/** Prefix of the downloaded diagnostic report inside a run directory. */
export const DIAGNOSTICS_REPORT_PREFIX = 'diagnostics-'

/** Extension of the downloaded diagnostic report. */
export const DIAGNOSTICS_REPORT_EXTENSION = '.txt'

/**
 * Upper bound on the collision suffixes tried when creating a run directory.
 *
 * A collision only happens when several runs start within the same second, so
 * the bound is only a guard against an unbounded loop.
 */
const MAX_RUN_DIRECTORY_ATTEMPTS = 10_000

/** Human-readable list of the expected columns, for error messages. */
const RESULT_COLUMNS_LABEL = RESULT_COLUMNS.map((column) => `'${column}'`).join(', ')

/**
 * Error raised when the downloaded workbook does not match the export contract
 * or when the artifact directory cannot be prepared.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class ResultStageError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ResultStageError'
    this.code = code
  }
}

/**
 * Map a result-stage failure onto the exit code of the scenario.
 *
 * A downloaded workbook that is missing, empty, malformed or does not carry
 * the expected sheet, columns or row count is a regression of the application
 * output (`1`); a report directory that cannot be prepared is an
 * infrastructure failure (`3`).
 *
 * Args:
 *   error: Failure raised by the result stage.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export function exitCodeForResultError(error) {
  switch (error.code) {
    case 'actual_workbook_missing':
    case 'actual_workbook_empty':
    case 'actual_workbook_unreadable':
    case 'actual_sheet_missing':
    case 'actual_columns_mismatch':
    case 'actual_row_count_mismatch':
      return 1
    default:
      return 3
  }
}

/**
 * Format a moment as the `YYYYMMDD-HHMMSS` stamp used in artifact names.
 *
 * The stamp is built from the local time components of the given date so that
 * the name of an artifact matches the wall-clock moment of the run.
 *
 * Args:
 *   date: Moment to format.
 *
 * Returns:
 *   The timestamp, for example `20260102-030405`.
 */
export function formatRunTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/**
 * Build the name of the downloaded workbook for a run.
 *
 * Args:
 *   timestamp: Stamp produced by {@link formatRunTimestamp}.
 *
 * Returns:
 *   The file name, for example `actual-20260102-030405.xlsx`.
 */
export function actualWorkbookName(timestamp) {
  return `${ACTUAL_WORKBOOK_PREFIX}${timestamp}${WORKBOOK_EXTENSION}`
}

/**
 * Create an isolated report directory for a single run.
 *
 * The directory is created atomically under the report root, so two runs that
 * start within the same second cannot share or overwrite each other's
 * artifacts: the first one gets `run-<timestamp>` and a colliding run gets the
 * next free `run-<timestamp>-<n>` suffix.
 *
 * Args:
 *   reportDir: Report root that holds the per-run directories.
 *   timestamp: Stamp produced by {@link formatRunTimestamp}.
 *
 * Returns:
 *   The absolute path of the freshly created run directory.
 *
 * Raises:
 *   ResultStageError: When the report root cannot be created or no free run
 *     directory can be allocated.
 */
export function createRunDirectory(reportDir, timestamp) {
  try {
    mkdirSync(reportDir, { recursive: true })
  } catch {
    throw new ResultStageError(
      'report_dir_unavailable',
      `Не удалось создать каталог отчётов '${reportDir}'.`,
    )
  }

  const base = join(reportDir, `${RUN_DIRECTORY_PREFIX}${timestamp}`)
  for (let suffix = 0; suffix < MAX_RUN_DIRECTORY_ATTEMPTS; suffix += 1) {
    const candidate = suffix === 0 ? base : `${base}-${suffix}`
    try {
      mkdirSync(candidate)
      return candidate
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw new ResultStageError(
          'report_dir_unavailable',
          `Не удалось создать каталог отчётов '${candidate}'.`,
        )
      }
    }
  }

  throw new ResultStageError(
    'report_dir_unavailable',
    `Не удалось выделить свободный каталог запуска в '${reportDir}'.`,
  )
}

/**
 * Build the absolute path of the downloaded workbook of a run.
 *
 * Args:
 *   runDir: Run directory returned by {@link createRunDirectory}.
 *   timestamp: Stamp produced by {@link formatRunTimestamp}.
 *
 * Returns:
 *   The absolute path of the `actual-YYYYMMDD-HHMMSS.xlsx` artifact.
 */
export function actualWorkbookPath(runDir, timestamp) {
  return join(runDir, actualWorkbookName(timestamp))
}

/**
 * Build the absolute path of the downloaded diagnostic report of a run.
 *
 * The report carries recognised medical text, so the caller only uses this path
 * for a protected local directory and never for a CI artifact. The engine
 * identifier is part of the name because the comparative scenario collects one
 * report per engine into the same protected directory.
 *
 * Args:
 *   directory: Protected directory that holds the diagnostic reports.
 *   timestamp: Stamp produced by {@link formatRunTimestamp}.
 *   engineId: Identifier of the engine the report belongs to.
 *
 * Returns:
 *   The absolute path of the `<engineId>-diagnostics-YYYYMMDD-HHMMSS.txt`
 *   artifact.
 */
export function diagnosticsReportPath(directory, timestamp, engineId) {
  return join(
    directory,
    `${engineId}-${DIAGNOSTICS_REPORT_PREFIX}${timestamp}${DIAGNOSTICS_REPORT_EXTENSION}`,
  )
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
 * Check that the header row of the workbook carries the four output columns.
 *
 * Args:
 *   header: Raw header cells of the worksheet.
 *
 * Raises:
 *   ResultStageError: When a column is missing, reordered or extra.
 */
function assertResultColumns(header) {
  const found = header.map((cell) => String(cell))
  const matches =
    found.length >= RESULT_COLUMNS.length &&
    RESULT_COLUMNS.every((column, index) => found[index] === column) &&
    found.slice(RESULT_COLUMNS.length).every((cell) => cell === '')
  if (matches) {
    return
  }

  throw new ResultStageError(
    'actual_columns_mismatch',
    `Колонки листа '${EXCEL_SHEET_NAME}' не соответствуют формату. Ожидается строго: ${RESULT_COLUMNS_LABEL}.`,
  )
}

/**
 * Validate the workbook downloaded from the application.
 *
 * The file is opened read-only and is never modified. The check verifies that
 * the artifact exists, is a non-empty `.xlsx` container, carries the expected
 * worksheet with the four output columns and has exactly one data row per
 * processed image.
 *
 * Args:
 *   workbookPath: Absolute path of the downloaded `actual-*.xlsx` file.
 *   expectedRowCount: Number of processed images the workbook must describe.
 *
 * Returns:
 *   A description of the validated workbook: its sheet name, columns and data
 *   row count.
 *
 * Raises:
 *   ResultStageError: When the file is missing, empty, unreadable, has no
 *     expected worksheet, a wrong header or a wrong number of rows.
 */
export function validateActualWorkbook(workbookPath, expectedRowCount) {
  if (!isFile(workbookPath)) {
    throw new ResultStageError(
      'actual_workbook_missing',
      `Скачанный Excel не найден: '${workbookPath}'. Приложение не инициировало скачивание.`,
    )
  }

  let container
  try {
    container = readFileSync(workbookPath)
  } catch {
    throw new ResultStageError(
      'actual_workbook_unreadable',
      `Не удалось прочитать скачанный Excel: файл повреждён или недоступен для чтения.`,
    )
  }

  if (container.length === 0) {
    throw new ResultStageError('actual_workbook_empty', 'Скачанный Excel пуст.')
  }

  // An `.xlsx` file is a ZIP container; a file without the `PK` signature is
  // corrupt or of a different format and must not be parsed as a spreadsheet.
  const isZip = container[0] === 0x50 && container[1] === 0x4b
  if (!isZip) {
    throw new ResultStageError(
      'actual_workbook_unreadable',
      'Скачанный Excel повреждён или имеет неподдерживаемый формат.',
    )
  }

  let workbook
  try {
    workbook = XLSX.read(container, { type: 'buffer' })
  } catch {
    throw new ResultStageError(
      'actual_workbook_unreadable',
      'Скачанный Excel повреждён или имеет неподдерживаемый формат.',
    )
  }

  if (!workbook.SheetNames.includes(EXCEL_SHEET_NAME)) {
    throw new ResultStageError(
      'actual_sheet_missing',
      `В скачанном Excel отсутствует лист '${EXCEL_SHEET_NAME}'.`,
    )
  }

  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false })
  if (grid.length === 0) {
    throw new ResultStageError(
      'actual_sheet_missing',
      `Лист '${EXCEL_SHEET_NAME}' скачанного Excel пуст: отсутствует строка заголовка.`,
    )
  }

  assertResultColumns(grid[0] ?? [])

  const rowCount = grid.length - 1
  if (rowCount !== expectedRowCount) {
    throw new ResultStageError(
      'actual_row_count_mismatch',
      `Число строк скачанного Excel (${rowCount}) не совпадает с числом обработанных изображений (${expectedRowCount}).`,
    )
  }

  return { sheetName: EXCEL_SHEET_NAME, columns: [...RESULT_COLUMNS], rowCount }
}
