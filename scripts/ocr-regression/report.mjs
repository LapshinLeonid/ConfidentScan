// Report stage of the OCR regression scenario.
//
// After the comparison stage has paired every reference document with the row
// the application produced, this module turns that outcome into the two reports
// the scenario owes its caller: a short human-readable text report for stdout
// and a machine-readable JSON report stored inside the run directory.
//
// Confidentiality is the primary concern. The default text and JSON reports
// never carry recognised values: a mismatch is described by file name and field
// name only, so neither the CI console nor the machine-readable artifact can
// leak `ФИО`, anamnesis, diagnoses or any other medical content. The values of
// the expected and actual cells are only ever written by {@link writeDetailedReport},
// which the runner invokes exclusively behind an explicit opt-in flag and only
// inside a dedicated protected directory.
//
// All diagnostics produced here mention file names, field names, counts and
// paths only. They never contain recognised medical values.

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** File name of the machine-readable JSON report inside a run directory. */
export const JSON_REPORT_FILE_NAME = 'report.json'

/** File name of the detailed local report inside the protected directory. */
export const DETAILED_REPORT_FILE_NAME = 'detailed-report.json'

/**
 * Error raised when a report cannot be written.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class ReportStageError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ReportStageError'
    this.code = code
  }
}

/**
 * Map a report-stage failure onto the exit code of the scenario.
 *
 * A report that cannot be written is an infrastructure failure (`3`): the run
 * itself may have produced a valid comparison, but the scenario cannot present
 * its result.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export function exitCodeForReportError() {
  // A report that cannot be written is always an infrastructure failure: the
  // comparison may have succeeded, but the scenario cannot present its result.
  return 3
}

/**
 * Build the machine-readable JSON report of a run.
 *
 * The report never carries recognised values: mismatches are reduced to the
 * file name and the field name. The application build version is optional and
 * becomes `null` when the caller does not provide one, so a missing version
 * cannot break the report.
 *
 * Args:
 *   options: Report inputs.
 *   options.startedAt: Moment the run started.
 *   options.finishedAt: Moment the report was assembled.
 *   options.appVersion: Build version or identifier of the deployed
 *     application, or `null` when it is not available.
 *   options.comparison: Outcome of the comparison stage.
 *   options.artifacts: Paths of the artifacts saved by the run.
 *
 * Returns:
 *   The JSON-serializable report.
 */
export function buildJsonReport({ startedAt, finishedAt, appVersion, comparison, artifacts }) {
  const summary = comparison.summary

  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    appVersion: appVersion ?? null,
    documents: {
      total: summary.documents,
      passed: summary.passed,
      failed: summary.failed,
      results: comparison.documents.map((document) => ({
        file: document.file,
        passed: document.passed,
        mismatchedFields: [...document.mismatchedFields],
      })),
    },
    fields: {
      compared: summary.comparedFields,
      matched: summary.matchedFields,
      mismatched: summary.mismatchedFields,
    },
    historyMetrics: summary.historyMetrics,
    mismatches: summary.mismatches.map((mismatch) => ({
      file: mismatch.file,
      field: mismatch.field,
    })),
    artifacts: {
      runDirectory: artifacts.runDirectory,
      actualWorkbook: artifacts.actualWorkbook,
      jsonReport: artifacts.jsonReport,
      detailedReport: artifacts.detailedReport ?? null,
    },
  }
}

/**
 * Serialize a report as valid, human-readable JSON.
 *
 * `JSON.stringify` performs the escaping of file and field names, so names that
 * contain quotes, backslashes, control characters or non-ASCII text still yield
 * a document that parses back to the same values.
 *
 * Args:
 *   report: Report produced by {@link buildJsonReport}.
 *
 * Returns:
 *   The pretty-printed JSON text, terminated by a newline.
 */
export function serializeJsonReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`
}

/**
 * Write the machine-readable JSON report into the run directory.
 *
 * Args:
 *   path: Absolute path of the `report.json` file to write.
 *   report: Report produced by {@link buildJsonReport}.
 *
 * Returns:
 *   The path that was written.
 *
 * Raises:
 *   ReportStageError: When the file cannot be written.
 */
export function writeJsonReport(path, report) {
  try {
    writeFileSync(path, serializeJsonReport(report), 'utf8')
  } catch {
    throw new ReportStageError(
      'json_report_write_failed',
      `Не удалось записать JSON-отчёт '${path}'.`,
    )
  }
  return path
}

/**
 * Format the short human-readable text report.
 *
 * The report lists every document with its status and names the field of every
 * mismatch, so a reader can tell which document and which field failed. It
 * never prints the expected or actual values, which keeps it safe for CI and
 * SSH logs.
 *
 * Args:
 *   report: Report produced by {@link buildJsonReport}.
 *
 * Returns:
 *   The text report, terminated by a newline.
 */
export function formatTextReport(report) {
  const lines = [
    'OCR REGRESSION TESTS',
    '',
    `Documents: ${report.documents.total}`,
    `Passed:    ${report.documents.passed}`,
    `Failed:    ${report.documents.failed}`,
    '',
  ]

  for (const document of report.documents.results) {
    lines.push(`${document.file} [${document.passed ? 'PASS' : 'FAIL'}]`)
    for (const field of document.mismatchedFields) {
      lines.push(`  Field: ${field}`)
    }
  }

  lines.push('', ...formatHistoryMetrics(report.historyMetrics))
  lines.push(`Result: ${report.documents.failed === 0 ? 'PASSED' : 'FAILED'}`)
  lines.push(`Exit code: ${report.documents.failed === 0 ? 0 : 1}`)
  return `${lines.join('\n')}\n`
}

/** Numeric-only history report; rates can exceed 100% due to insertions. */
export function formatHistoryMetrics(metrics) {
  if (metrics === null || metrics === undefined) {
    return ['History CER/WER: unavailable']
  }
  const describe = (metric) =>
    `${metric.distance}/${metric.referenceLength} = ${metric.rate === null ? '—' : `${(metric.rate * 100).toFixed(2)}%`}`
  return [
    `History documents: ${metrics.documents}`,
    `History CER: ${describe(metrics.cer)}`,
    `History WER: ${describe(metrics.wer)}`,
  ]
}

/**
 * Build the detailed local report with the expected and actual values.
 *
 * The report covers the documents that failed the comparison and, for each of
 * them, the fields that did not match together with the reference and observed
 * values. It is meant for a protected local directory only and must never be
 * published to CI or SSH logs.
 *
 * Args:
 *   options: Detailed report inputs.
 *   options.startedAt: Moment the run started.
 *   options.finishedAt: Moment the report was assembled.
 *   options.appVersion: Build version or identifier of the deployed
 *     application, or `null` when it is not available.
 *   options.comparison: Outcome of the comparison stage.
 *   options.expectedRows: Reference rows, in workbook order.
 *   options.actualRows: Actual rows, in worksheet order.
 *
 * Returns:
 *   The JSON-serializable detailed report.
 */
export function buildDetailedReport({
  startedAt,
  finishedAt,
  appVersion,
  comparison,
  expectedRows,
  actualRows,
}) {
  const documents = []

  comparison.documents.forEach((document, index) => {
    if (document.passed) {
      return
    }

    const reference = expectedRows[index]
    const actual = actualRows[index] ?? {}
    const fields = document.mismatchedFields.map((field) => ({
      field,
      expected: reference?.values?.[field] ?? null,
      actual: actual[field] ?? null,
    }))

    documents.push({ file: document.file, fields })
  })

  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    appVersion: appVersion ?? null,
    documents,
  }
}

/**
 * Write the detailed local report into a protected directory.
 *
 * The directory is created with owner-only permissions when it does not exist
 * yet, and the file is created with owner-only permissions as well, so the
 * recognised values stay readable to the operator alone. An existing directory
 * keeps its own permissions.
 *
 * Args:
 *   directory: Protected directory that holds the detailed report.
 *   report: Detailed report produced by {@link buildDetailedReport}.
 *
 * Returns:
 *   The absolute path of the written report.
 *
 * Raises:
 *   ReportStageError: When the directory cannot be created or the file cannot
 *     be written.
 */
export function writeDetailedReport(directory, report) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    // An existing directory keeps whatever mode it already had, so the mode is
    // re-applied here: the report carries medical values and the directory must
    // stay owner-only no matter how it was created.
    chmodSync(directory, 0o700)
  } catch {
    throw new ReportStageError(
      'detailed_report_dir_unavailable',
      `Не удалось подготовить защищённый каталог подробного отчёта '${directory}'.`,
    )
  }

  const path = join(directory, DETAILED_REPORT_FILE_NAME)
  try {
    writeFileSync(path, serializeJsonReport(report), { encoding: 'utf8', mode: 0o600 })
  } catch {
    throw new ReportStageError(
      'detailed_report_write_failed',
      `Не удалось записать подробный отчёт '${path}'.`,
    )
  }
  return path
}
