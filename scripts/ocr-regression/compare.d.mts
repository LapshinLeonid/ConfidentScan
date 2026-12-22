/** The four target fields, in the exact order of the export contract. */
export declare const COMPARISON_FIELDS: readonly string[]

/** The field whose values are compared numerically rather than as text. */
export declare const DAYS_FIELD: string

/** The field measured by CER/WER. */
export declare const HISTORY_FIELD: string

/** The target fields compared as text after safe whitespace normalization. */
export declare const TEXT_FIELDS: readonly string[]

/** Value of a single cell of a comparison row. */
export type ComparisonCellValue = string | number | null

/** A reference row as consumed by the comparison. */
export interface ComparisonReferenceRow {
  /** File name the row describes. */
  readonly file: string

  /** Reference cell values keyed by the reference column names. */
  readonly values: Record<string, ComparisonCellValue>
}

/** An actual row read back from the downloaded workbook. */
export type ComparisonActualRow = Record<string, ComparisonCellValue>

/** A single field mismatch, described without its values. */
export interface ComparisonMismatch {
  /** File name of the document the mismatch belongs to. */
  readonly file: string

  /** Name of the field that did not match. */
  readonly field: string
}

/** Comparison outcome of a single document. */
export interface DocumentComparison {
  /** File name of the document. */
  readonly file: string

  /** `true` when every target field matched. */
  readonly passed: boolean

  /** Names of the fields that did not match, in field order. */
  readonly mismatchedFields: string[]
}

/** Micro-averaged edit-distance metric: distance sum divided by reference length sum. */
export interface EditDistanceMetric {
  readonly distance: number
  readonly referenceLength: number
  readonly rate: number | null
}

/** Supplementary history metrics, calculated only for nonblank reference histories. */
export interface HistoryMetrics {
  readonly documents: number
  readonly cer: EditDistanceMetric
  readonly wer: EditDistanceMetric
}

/** Aggregated counts of a comparison run. */
export interface ComparisonSummary {
  readonly historyMetrics: HistoryMetrics

  /** Number of compared documents. */
  readonly documents: number

  /** Number of documents whose every field matched. */
  readonly passed: number

  /** Number of documents with at least one mismatched field. */
  readonly failed: number

  /** Total number of compared fields. */
  readonly comparedFields: number

  /** Number of fields that matched. */
  readonly matchedFields: number

  /** Number of fields that did not match. */
  readonly mismatchedFields: number

  /** Every mismatch, described by file name and field name only. */
  readonly mismatches: ComparisonMismatch[]
}

/** Result of comparing the actual workbook with the reference. */
export interface ComparisonResult {
  /** Per-document comparison, in reference order. */
  readonly documents: DocumentComparison[]

  /** Aggregated counts of the comparison. */
  readonly summary: ComparisonSummary
}

/** Error raised when the comparison cannot be performed. */
export declare class CompareStageError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Map a comparison-stage failure onto the exit code of the scenario.
 *
 * Args:
 *   error: Failure raised by the comparison stage.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export declare function exitCodeForCompareError(error: CompareStageError): number

/**
 * Check whether a value is an empty cell.
 *
 * Args:
 *   value: Raw cell value.
 *
 * Returns:
 *   `true` when the value carries no content.
 */
export declare function isBlankValue(value: unknown): boolean

/**
 * Normalize a text value without changing its meaning.
 *
 * Args:
 *   value: Raw cell value.
 *
 * Returns:
 *   The normalized text, or the empty string for an empty cell.
 */
export declare function normalizeText(value: unknown): string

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
export declare function compareTextField(expected: unknown, actual: unknown): boolean

/**
 * Compare two values of the numeric days field.
 *
 * Args:
 *   expected: Reference cell value.
 *   actual: Actual cell value.
 *
 * Returns:
 *   `true` when both values are empty or both carry the same number.
 */
export declare function compareDayField(expected: unknown, actual: unknown): boolean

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
export declare function compareField(field: string, expected: unknown, actual: unknown): boolean

/**
 * Read the data rows of the workbook downloaded from the application.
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
export declare function readActualRows(workbookPath: string): ComparisonActualRow[]

/**
 * Compare the actual workbook rows with the reference rows.
 *
 * Args:
 *   expectedRows: Reference rows in workbook order.
 *   actualRows: Actual rows in worksheet order.
 *
 * Returns:
 *   The per-document comparison together with its summary.
 *
 * Raises:
 *   CompareStageError: When the row counts differ.
 */
export declare function compareDocuments(
  expectedRows: readonly ComparisonReferenceRow[],
  actualRows: readonly ComparisonActualRow[],
): ComparisonResult
