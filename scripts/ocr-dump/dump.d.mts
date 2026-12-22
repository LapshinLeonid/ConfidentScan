/** Target fields rendered for every document, in the export contract order. */
export declare const DUMP_FIELDS: readonly string[]

/** Indentation of a field line inside a document block. */
export declare const FIELD_INDENT: string

/** Indentation of a continuation line of a multi-line field value. */
export declare const CONTINUATION_INDENT: string

/** A reference row as consumed by the dump. */
export interface DumpReferenceRow {
  /** File name the row describes. */
  readonly file: string
}

/** An actual row read back from the downloaded workbook. */
export type DumpActualRow = Record<string, string | number | null>

/** Error raised when the recognition output cannot be rendered. */
export declare class DumpStageError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Render a single cell value as text.
 *
 * Args:
 *   value: Raw cell value produced by SheetJS.
 *
 * Returns:
 *   The textual representation of the value.
 */
export declare function formatCellValue(value: unknown): string

/**
 * Extract the build (commit) identifier from a diagnostic report header.
 *
 * Args:
 *   text: Content of a diagnostic report produced by the application.
 *
 * Returns:
 *   The commit identifier, or `undefined` when the report carries none.
 */
export declare function parseDiagnosticsBuildId(text: string): string | undefined

/**
 * Build the log lines that publish the recognition result of every document.
 *
 * Args:
 *   expectedRows: Reference rows in workbook order, each with a `file` name.
 *   actualRows: Actual rows in worksheet order, each keyed by the four target
 *     fields.
 *   engineId: Identifier of the OCR engine the values were recognised with, or
 *     `undefined` when the result is not attributed to an engine. When set, the
 *     document heading names the engine.
 *   buildId: Commit or build identifier the deployed application was built
 *     from, or `undefined` when it is not known. When set, a leading `Build:`
 *     line attributes the report to the exact code that produced it.
 *
 * Returns:
 *   The lines to write, in document order.
 *
 * Raises:
 *   DumpStageError: When the row counts differ.
 */
export declare function buildDumpLines(
  expectedRows: readonly DumpReferenceRow[],
  actualRows: readonly DumpActualRow[],
  engineId?: string,
  buildId?: string,
): string[]
