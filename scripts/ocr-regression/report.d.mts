import type { ComparisonActualRow, ComparisonResult, HistoryMetrics } from './compare.mjs'
import type { ReferenceRow } from './dataset.mjs'

/** File name of the machine-readable JSON report inside a run directory. */
export declare const JSON_REPORT_FILE_NAME: string

/** File name of the detailed local report inside the protected directory. */
export declare const DETAILED_REPORT_FILE_NAME: string

/** A single mismatch, described by file name and field name only. */
export interface ReportMismatch {
  /** File name of the document the mismatch belongs to. */
  readonly file: string

  /** Name of the field that did not match. */
  readonly field: string
}

/** Comparison outcome of a single document, without its values. */
export interface ReportDocumentResult {
  /** File name of the document. */
  readonly file: string

  /** `true` when every target field matched. */
  readonly passed: boolean

  /** Names of the fields that did not match. */
  readonly mismatchedFields: string[]
}

/** Paths of the artifacts saved by a run. */
export interface ReportArtifacts {
  /** Directory that isolates the artifacts of the run. */
  readonly runDirectory: string

  /** Path of the downloaded actual workbook. */
  readonly actualWorkbook: string

  /** Path of the machine-readable JSON report. */
  readonly jsonReport: string

  /** Path of the detailed report, or `null` when it was not produced. */
  readonly detailedReport: string | null
}

/** Machine-readable JSON report of a run. */
export interface JsonReport {
  readonly historyMetrics: HistoryMetrics

  /** ISO timestamp of the moment the run started. */
  readonly startedAt: string

  /** ISO timestamp of the moment the report was assembled. */
  readonly finishedAt: string

  /** Build version or identifier of the application, or `null`. */
  readonly appVersion: string | null

  /** Per-document outcome of the comparison. */
  readonly documents: {
    /** Number of compared documents. */
    readonly total: number

    /** Number of documents whose every field matched. */
    readonly passed: number

    /** Number of documents with at least one mismatched field. */
    readonly failed: number

    /** Per-document outcome, in reference order. */
    readonly results: ReportDocumentResult[]
  }

  /** Per-field outcome of the comparison. */
  readonly fields: {
    /** Total number of compared fields. */
    readonly compared: number

    /** Number of fields that matched. */
    readonly matched: number

    /** Number of fields that did not match. */
    readonly mismatched: number
  }

  /** Every mismatch, described by file name and field name only. */
  readonly mismatches: ReportMismatch[]

  /** Paths of the artifacts saved by the run. */
  readonly artifacts: ReportArtifacts
}

/** A single field of the detailed report, with its values. */
export interface DetailedReportField {
  /** Name of the field that did not match. */
  readonly field: string

  /** Reference value, or `null` for an empty cell. */
  readonly expected: string | number | null

  /** Observed value, or `null` for an empty cell. */
  readonly actual: string | number | null
}

/** Detailed outcome of a single failed document. */
export interface DetailedReportDocument {
  /** File name of the document. */
  readonly file: string

  /** Mismatched fields with their reference and observed values. */
  readonly fields: DetailedReportField[]
}

/** Detailed local report with the expected and actual values. */
export interface DetailedReport {
  /** ISO timestamp of the moment the run started. */
  readonly startedAt: string

  /** ISO timestamp of the moment the report was assembled. */
  readonly finishedAt: string

  /** Build version or identifier of the application, or `null`. */
  readonly appVersion: string | null

  /** Failed documents with their mismatched values. */
  readonly documents: DetailedReportDocument[]
}

/** Error raised when a report cannot be written. */
export declare class ReportStageError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Map a report-stage failure onto the exit code of the scenario.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export declare function exitCodeForReportError(): number

/**
 * Build the machine-readable JSON report of a run.
 *
 * Args:
 *   options: Report inputs.
 *
 * Returns:
 *   The JSON-serializable report.
 */
export declare function buildJsonReport(options: {
  startedAt: Date
  finishedAt: Date
  appVersion?: string | null
  comparison: ComparisonResult
  artifacts: ReportArtifacts
}): JsonReport

/**
 * Serialize a report as valid, human-readable JSON.
 *
 * Args:
 *   report: Report produced by `buildJsonReport`.
 *
 * Returns:
 *   The pretty-printed JSON text, terminated by a newline.
 */
export declare function serializeJsonReport(report: JsonReport): string

/**
 * Write the machine-readable JSON report into the run directory.
 *
 * Args:
 *   path: Absolute path of the `report.json` file to write.
 *   report: Report produced by `buildJsonReport`.
 *
 * Returns:
 *   The path that was written.
 *
 * Raises:
 *   ReportStageError: When the file cannot be written.
 */
export declare function writeJsonReport(path: string, report: JsonReport): string

/**
 * Format the short human-readable text report.
 *
 * Args:
 *   report: Report produced by `buildJsonReport`.
 *
 * Returns:
 *   The text report, terminated by a newline.
 */
export declare function formatTextReport(report: JsonReport): string

/**
 * Build the detailed local report with the expected and actual values.
 *
 * Args:
 *   options: Detailed report inputs.
 *
 * Returns:
 *   The JSON-serializable detailed report.
 */
export declare function buildDetailedReport(options: {
  startedAt: Date
  finishedAt: Date
  appVersion?: string | null
  comparison: ComparisonResult
  expectedRows: readonly ReferenceRow[]
  actualRows: readonly ComparisonActualRow[]
}): DetailedReport

/**
 * Write the detailed local report into a protected directory.
 *
 * Args:
 *   directory: Protected directory that holds the detailed report.
 *   report: Detailed report produced by `buildDetailedReport`.
 *
 * Returns:
 *   The absolute path of the written report.
 *
 * Raises:
 *   ReportStageError: When the directory cannot be created or the file cannot
 *     be written.
 */
export declare function writeDetailedReport(directory: string, report: DetailedReport): string

/** Format numeric-only history error metrics. */
export declare function formatHistoryMetrics(metrics: HistoryMetrics | null): string[]
