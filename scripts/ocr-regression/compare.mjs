// Comparison stage of the OCR regression scenario.
//
// After the result stage has validated the workbook downloaded from the
// application, this module compares it with the reference `expected.xlsx` row
// by row and field by field. The comparison is deliberately strict: every one
// of the four target fields is compared for every document and any difference
// is reported as a mismatch. For the strict outcome there is no fuzzy matching,
// no synonym or terminology substitution, no punctuation stripping and no
// "fixing up" of the actual value before it is compared.
//
// Mapping rule: the application export carries only the four target fields and
// no document identifier, while the browser stage has already verified that the
// interface kept the exact upload order of the reference rows. The comparison
// therefore pairs the `i`-th actual row with the `i`-th reference row, and it
// refuses to run when the two row counts differ instead of pairing rows by a
// coincidental order.
//
// The comparison result never carries field values: mismatches are described by
// file name and field name only, so a report built from it cannot leak
// recognised medical data.

import { readFileSync } from 'node:fs'

// `xlsx` (the `xlsx-js-style` fork) is CommonJS; Node ESM exposes it only as the default export.
import XLSX from 'xlsx'

import { EXCEL_SHEET_NAME, RESULT_COLUMNS } from './result.mjs'

/**
 * The four target fields, in the exact order of the export contract. They are
 * the fields the comparison covers for every document.
 */
export const COMPARISON_FIELDS = [...RESULT_COLUMNS]

/** The field whose values are compared numerically rather than as text. */
export const DAYS_FIELD = 'Количество дней в стационаре'

/** The only target field for the supplementary edit-distance metrics. */
export const HISTORY_FIELD = 'История болезни'

/** The target fields compared as text after safe whitespace normalization. */
export const TEXT_FIELDS = COMPARISON_FIELDS.filter((field) => field !== DAYS_FIELD)

/**
 * Error raised when the comparison cannot be performed.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class CompareStageError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'CompareStageError'
    this.code = code
  }
}

/**
 * Map a comparison-stage failure onto the exit code of the scenario.
 *
 * A row count that differs from the reference means the result cannot be
 * paired with the reference documents and is treated as a regression (`1`); an
 * unreadable artifact is an infrastructure failure (`3`).
 *
 * Args:
 *   error: Failure raised by the comparison stage.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export function exitCodeForCompareError(error) {
  switch (error.code) {
    case 'row_count_mismatch':
      return 1
    default:
      return 3
  }
}

/**
 * Check whether a value is an empty cell.
 *
 * An empty cell is `null`, `undefined`, the empty string, or a string that
 * consists of whitespace only. It is treated as an empty value everywhere.
 *
 * Args:
 *   value: Raw cell value produced by SheetJS.
 *
 * Returns:
 *   `true` when the value carries no content.
 */
export function isBlankValue(value) {
  if (value === undefined || value === null) {
    return true
  }
  if (typeof value === 'string') {
    return value.trim() === ''
  }
  return false
}

/**
 * Normalize a text value without changing its meaning.
 *
 * The normalization only removes differences that are not part of the content:
 * `CRLF` and `CR` line breaks become `LF`, every run of whitespace (including
 * line breaks and non-breaking spaces) becomes a single space, and leading and
 * trailing whitespace is removed. An empty cell becomes the empty string. The
 * characters, digits, punctuation and word order of the value are preserved
 * exactly, so no negation, number or term is ever dropped or replaced.
 *
 * Args:
 *   value: Raw cell value produced by SheetJS.
 *
 * Returns:
 *   The normalized text, or the empty string for an empty cell.
 */
export function normalizeText(value) {
  if (isBlankValue(value)) {
    return ''
  }
  return String(value).replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim()
}

/** Supplementary normalization only; never used by the strict comparison. */
function normalizeHistory(value) {
  return normalizeText(value).normalize('NFC').toLowerCase()
}

/** Levenshtein distance with two rows and memory proportional to the shorter sequence. */
function editDistance(reference, observed) {
  if (observed.length > reference.length) {
    return editDistance(observed, reference)
  }
  let previous = Array.from({ length: observed.length + 1 }, (_, index) => index)
  let current = new Array(observed.length + 1)
  for (let i = 1; i <= reference.length; i += 1) {
    current[0] = i
    for (let j = 1; j <= observed.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (reference[i - 1] === observed[j - 1] ? 0 : 1),
      )
    }
    ;[previous, current] = [current, previous]
  }
  return previous[observed.length]
}

/** Counts for a single nonblank reference; no recognized content leaves this function. */
function compareHistory(expected, actual) {
  const reference = normalizeHistory(expected)
  if (reference.length === 0) {
    return null
  }
  const observed = normalizeHistory(actual)
  const referenceChars = Array.from(reference)
  const observedChars = Array.from(observed)
  const referenceWords = reference.split(' ')
  const observedWords = observed === '' ? [] : observed.split(' ')
  return {
    cer: {
      distance: editDistance(referenceChars, observedChars),
      referenceLength: referenceChars.length,
    },
    wer: {
      distance: editDistance(referenceWords, observedWords),
      referenceLength: referenceWords.length,
    },
  }
}

function emptyMetric() {
  return { distance: 0, referenceLength: 0, rate: null }
}

function addMetric(total, metric) {
  total.distance += metric.distance
  total.referenceLength += metric.referenceLength
  total.rate = total.referenceLength === 0 ? null : total.distance / total.referenceLength
}

/**
 * Interpret a value as a number for the numeric field comparison.
 *
 * Args:
 *   value: Raw cell value produced by SheetJS.
 *
 * Returns:
 *   `{ kind: 'empty' }` for an empty cell, `{ kind: 'number', value }` for a
 *   finite number or a text that parses as one, and `{ kind: 'invalid' }`
 *   otherwise.
 */
function parseDay(value) {
  if (isBlankValue(value)) {
    return { kind: 'empty' }
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'invalid' }
  }
  const parsed = Number(String(value).trim())
  return Number.isFinite(parsed) ? { kind: 'number', value: parsed } : { kind: 'invalid' }
}

/**
 * Compare two text values after safe normalization.
 *
 * Args:
 *   expected: Reference cell value.
 *   actual: Actual cell value.
 *
 * Returns:
 *   `true` when the normalized values are equal.
 */
export function compareTextField(expected, actual) {
  return normalizeText(expected) === normalizeText(actual)
}

/**
 * Compare two values of the numeric days field.
 *
 * The values are compared as numbers, not as their display format, so a number
 * cell and a text cell that carry the same number match. An empty reference
 * value matches only an empty actual value, and a value that cannot be read as
 * a finite number never matches a number.
 *
 * Args:
 *   expected: Reference cell value.
 *   actual: Actual cell value.
 *
 * Returns:
 *   `true` when both values are empty or both carry the same number.
 */
export function compareDayField(expected, actual) {
  const reference = parseDay(expected)
  const observed = parseDay(actual)

  if (reference.kind === 'empty' || observed.kind === 'empty') {
    return reference.kind === 'empty' && observed.kind === 'empty'
  }
  if (reference.kind === 'number' && observed.kind === 'number') {
    return reference.value === observed.value
  }
  return false
}

/**
 * Compare a single target field.
 *
 * Args:
 *   field: Name of the target field.
 *   expected: Reference cell value.
 *   actual: Actual cell value.
 *
 * Returns:
 *   `true` when the values match under the rule of the field.
 */
export function compareField(field, expected, actual) {
  if (field === DAYS_FIELD) {
    return compareDayField(expected, actual)
  }
  return compareTextField(expected, actual)
}

/**
 * Read the data rows of the workbook downloaded from the application.
 *
 * The rows are returned in their worksheet order, which is the order in which
 * the application exported the processed documents. The values are keyed by the
 * four target fields; a field that is absent from the header is read as an
 * empty value.
 *
 * Args:
 *   workbookPath: Absolute path of the downloaded `actual-*.xlsx` file.
 *
 * Returns:
 *   One record per data row, in worksheet order.
 *
 * Raises:
 *   CompareStageError: When the file cannot be read or the expected worksheet
 *     is missing.
 */
export function readActualRows(workbookPath) {
  let container
  let workbook
  try {
    container = readFileSync(workbookPath)
    workbook = XLSX.read(container, { type: 'buffer' })
  } catch {
    throw new CompareStageError(
      'actual_workbook_unreadable',
      'Не удалось прочитать скачанный Excel для сравнения: файл повреждён или недоступен.',
    )
  }

  // An `.xlsx` file is a ZIP container; a file without the `PK` signature is
  // corrupt or of a different format and must not be parsed as a spreadsheet.
  const isZip = container[0] === 0x50 && container[1] === 0x4b
  if (!isZip) {
    throw new CompareStageError(
      'actual_workbook_unreadable',
      'Скачанный Excel повреждён или имеет неподдерживаемый формат.',
    )
  }

  if (!workbook.SheetNames.includes(EXCEL_SHEET_NAME)) {
    throw new CompareStageError(
      'actual_sheet_missing',
      `В скачанном Excel отсутствует лист '${EXCEL_SHEET_NAME}'.`,
    )
  }

  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false })
  const header = (grid[0] ?? []).map((cell) => String(cell))
  const indexByField = new Map(header.map((name, index) => [name, index]))

  return grid.slice(1).map((cells) => {
    const row = {}
    for (const field of COMPARISON_FIELDS) {
      const index = indexByField.get(field)
      row[field] = index === undefined ? null : (cells[index] ?? null)
    }
    return row
  })
}

/**
 * Compare the actual workbook rows with the reference rows.
 *
 * Every one of the four target fields is compared for every document. The
 * `i`-th actual row is paired with the `i`-th reference row because the browser
 * stage has verified that the interface kept the upload order of the reference
 * rows; when the row counts differ the pairing is refused instead of falling
 * back to a coincidental order. A single mismatch makes the whole result a
 * failure.
 *
 * Args:
 *   expectedRows: Reference rows in workbook order, each with a `file` name and
 *     its `values` keyed by the reference column names.
 *   actualRows: Actual rows in worksheet order, each keyed by the four target
 *     fields.
 *
 * Returns:
 *   The per-document comparison together with its summary. Mismatches carry the
 *   file name and the field name only, never the values.
 *
 * Raises:
 *   CompareStageError: When the number of actual rows does not match the number
 *     of reference rows.
 */
export function compareDocuments(expectedRows, actualRows) {
  if (expectedRows.length !== actualRows.length) {
    throw new CompareStageError(
      'row_count_mismatch',
      `Число строк фактического Excel (${actualRows.length}) не совпадает с числом эталонных документов (${expectedRows.length}): сопоставление по порядку невозможно.`,
    )
  }

  const documents = []
  const mismatches = []
  let matchedFields = 0
  const historyMetrics = { documents: 0, cer: emptyMetric(), wer: emptyMetric() }

  expectedRows.forEach((reference, index) => {
    const actual = actualRows[index] ?? {}
    const mismatchedFields = []
    const history = compareHistory(reference.values[HISTORY_FIELD], actual[HISTORY_FIELD])
    if (history !== null) {
      historyMetrics.documents += 1
      addMetric(historyMetrics.cer, history.cer)
      addMetric(historyMetrics.wer, history.wer)
    }

    for (const field of COMPARISON_FIELDS) {
      const expected = reference.values[field]
      const observed = actual[field]
      if (compareField(field, expected, observed)) {
        matchedFields += 1
      } else {
        mismatchedFields.push(field)
        mismatches.push({ file: reference.file, field })
      }
    }

    documents.push({
      file: reference.file,
      passed: mismatchedFields.length === 0,
      mismatchedFields,
    })
  })

  const failed = documents.filter((document) => !document.passed).length
  const comparedFields = expectedRows.length * COMPARISON_FIELDS.length

  return {
    documents,
    summary: {
      documents: documents.length,
      passed: documents.length - failed,
      failed,
      comparedFields,
      matchedFields,
      mismatchedFields: mismatches.length,
      mismatches,
      historyMetrics,
    },
  }
}
