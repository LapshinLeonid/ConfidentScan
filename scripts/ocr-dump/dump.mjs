// Rendering stage of the OCR recognition-result dump.
//
// The regression scenario deliberately hides recognised medical values and
// describes a mismatch by file name and field name only. This module is the
// opposite end of that contract: it renders the recognised value of every
// target field for every document so that the dump runner can publish them,
// line by line, into the CI log.
//
// The values are rendered as-is, without comparison or normalization, because
// the purpose is to inspect the raw recognition output. The module is free of
// Playwright and of the file system: it only turns two ordered row lists into
// the lines that are written to stdout, which keeps the rendering directly
// testable.

import { RESULT_COLUMNS } from '../ocr-regression/result.mjs'

/**
 * Target fields rendered for every document, in the exact order of the export
 * contract.
 */
export const DUMP_FIELDS = [...RESULT_COLUMNS]

/** Indentation of a field line inside a document block. */
export const FIELD_INDENT = '  '

/** Indentation of a continuation line of a multi-line field value. */
export const CONTINUATION_INDENT = '    '

/**
 * Error raised when the recognition output cannot be rendered.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class DumpStageError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'DumpStageError'
    this.code = code
  }
}

/**
 * Extract the build (commit) identifier from a diagnostic report header.
 *
 * The application writes a `Commit: <id>` line into the header of its
 * diagnostic report. Reading it back lets a recognition report name the exact
 * build the deployed application was produced from, instead of relying on a
 * value that could drift from the deployment.
 *
 * Args:
 *   text: Content of a diagnostic report produced by the application.
 *
 * Returns:
 *   The commit identifier, or `undefined` when the report carries none.
 */
export function parseDiagnosticsBuildId(text) {
  for (const line of String(text).split(/\r\n?|\n/)) {
    const match = /^Commit: (.+)$/.exec(line)
    if (match !== null) {
      const value = match[1].trim()
      return value === '' ? undefined : value
    }
  }
  return undefined
}

/**
 * Render a single cell value as text.
 *
 * A missing cell becomes the empty string; every other value is rendered with
 * `String`, so a numeric days value keeps its digits and a text value keeps its
 * exact characters, including line breaks.
 *
 * Args:
 *   value: Raw cell value produced by SheetJS.
 *
 * Returns:
 *   The textual representation of the value.
 */
export function formatCellValue(value) {
  if (value === undefined || value === null) {
    return ''
  }
  return String(value)
}

/**
 * Build the log lines that publish the recognition result of every document.
 *
 * The `i`-th actual row is paired with the `i`-th reference row, because the
 * browser stage verified that the interface kept the upload order of the
 * reference rows. The pairing is refused when the two row counts differ instead
 * of silently pairing rows by a coincidental order.
 *
 * Every document starts with a heading line that names its file, followed by
 * one line per target field. A field whose value spans several lines is split
 * so that each physical line stays inside the document block and can be
 * distinguished from a new field.
 *
 * When `engineId` is set the heading also names the OCR engine the value came
 * from, so the values of several engines published one after another in the
 * same log stay attributable to the engine that produced them. Without an
 * engine the heading keeps its original shape.
 *
 * Args:
 *   expectedRows: Reference rows in workbook order, each with a `file` name.
 *   actualRows: Actual rows in worksheet order, each keyed by the four target
 *     fields.
 *   engineId: Identifier of the OCR engine the values were recognised with, or
 *     `undefined` when the result is not attributed to an engine.
 *   buildId: Commit or build identifier the deployed application was built
 *     from, or `undefined` when it is not known. When set, it is written on a
 *     leading line so a recognition report can be attributed to the exact code
 *     that produced it, not only to the engine.
 *
 * Returns:
 *   The lines to write, in document order, without a trailing newline.
 *
 * Raises:
 *   DumpStageError: When the number of actual rows does not match the number of
 *     reference rows.
 */
export function buildDumpLines(expectedRows, actualRows, engineId, buildId) {
  if (expectedRows.length !== actualRows.length) {
    throw new DumpStageError(
      'row_count_mismatch',
      `Число строк фактического Excel (${actualRows.length}) не совпадает с числом эталонных документов (${expectedRows.length}): сопоставление по порядку невозможно.`,
    )
  }

  const engineSuffix = engineId === undefined ? '' : ` (engine: ${engineId})`
  const lines = []
  if (buildId !== undefined && buildId !== '') {
    lines.push(`Build: ${buildId}`)
  }
  expectedRows.forEach((reference, index) => {
    const actual = actualRows[index] ?? {}
    lines.push(
      `===== document ${index + 1}/${expectedRows.length}: ${reference.file}${engineSuffix} =====`,
    )
    for (const field of DUMP_FIELDS) {
      const physical = formatCellValue(actual[field]).split('\n')
      lines.push(`${FIELD_INDENT}${field}: ${physical[0] ?? ''}`)
      for (const continuation of physical.slice(1)) {
        lines.push(`${CONTINUATION_INDENT}${continuation}`)
      }
    }
  })
  return lines
}
