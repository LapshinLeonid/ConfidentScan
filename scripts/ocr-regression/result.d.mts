/** Name of the single worksheet the application writes into the export workbook. */
export declare const EXCEL_SHEET_NAME: string

/** Output columns the application must write, in the exact required order. */
export declare const RESULT_COLUMNS: readonly string[]

/** Prefix of the per-run report directory inside the report root. */
export declare const RUN_DIRECTORY_PREFIX: string

/** Prefix of the downloaded workbook inside a per-run report directory. */
export declare const ACTUAL_WORKBOOK_PREFIX: string

/** Extension of the downloaded workbook. */
export declare const WORKBOOK_EXTENSION: string

/** Prefix of the downloaded diagnostic report inside a run directory. */
export declare const DIAGNOSTICS_REPORT_PREFIX: string

/** Extension of the downloaded diagnostic report. */
export declare const DIAGNOSTICS_REPORT_EXTENSION: string

/** Description of a validated downloaded workbook. */
export interface ValidatedActualWorkbook {
  /** Name of the validated worksheet. */
  readonly sheetName: string

  /** Output columns found on the worksheet, in order. */
  readonly columns: string[]

  /** Number of data rows, header excluded. */
  readonly rowCount: number
}

/** Error raised when the downloaded workbook does not match the export contract. */
export declare class ResultStageError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Map a result-stage failure onto the exit code of the scenario.
 *
 * Args:
 *   error: Failure raised by the result stage.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export declare function exitCodeForResultError(error: ResultStageError): number

/**
 * Format a moment as the `YYYYMMDD-HHMMSS` stamp used in artifact names.
 *
 * Args:
 *   date: Moment to format.
 *
 * Returns:
 *   The timestamp, for example `20260102-030405`.
 */
export declare function formatRunTimestamp(date: Date): string

/**
 * Build the name of the downloaded workbook for a run.
 *
 * Args:
 *   timestamp: Stamp produced by `formatRunTimestamp`.
 *
 * Returns:
 *   The file name, for example `actual-20260102-030405.xlsx`.
 */
export declare function actualWorkbookName(timestamp: string): string

/**
 * Create an isolated report directory for a single run.
 *
 * Args:
 *   reportDir: Report root that holds the per-run directories.
 *   timestamp: Stamp produced by `formatRunTimestamp`.
 *
 * Returns:
 *   The absolute path of the freshly created run directory.
 *
 * Raises:
 *   ResultStageError: When the report root cannot be created or no free run
 *     directory can be allocated.
 */
export declare function createRunDirectory(reportDir: string, timestamp: string): string

/**
 * Build the absolute path of the downloaded workbook of a run.
 *
 * Args:
 *   runDir: Run directory returned by `createRunDirectory`.
 *   timestamp: Stamp produced by `formatRunTimestamp`.
 *
 * Returns:
 *   The absolute path of the `actual-YYYYMMDD-HHMMSS.xlsx` artifact.
 */
export declare function actualWorkbookPath(runDir: string, timestamp: string): string

/**
 * Build the absolute path of the downloaded diagnostic report of a run.
 *
 * Args:
 *   directory: Protected directory that holds the diagnostic reports.
 *   timestamp: Stamp produced by `formatRunTimestamp`.
 *   engineId: Identifier of the engine the report belongs to.
 *
 * Returns:
 *   The absolute path of the `<engineId>-diagnostics-YYYYMMDD-HHMMSS.txt`
 *   artifact.
 */
export declare function diagnosticsReportPath(
  directory: string,
  timestamp: string,
  engineId: string,
): string

/**
 * Validate the workbook downloaded from the application.
 *
 * Args:
 *   workbookPath: Absolute path of the downloaded `actual-*.xlsx` file.
 *   expectedRowCount: Number of processed images the workbook must describe.
 *
 * Returns:
 *   A description of the validated workbook.
 *
 * Raises:
 *   ResultStageError: When the file is missing, empty, unreadable, has no
 *     expected worksheet, a wrong header or a wrong number of rows.
 */
export declare function validateActualWorkbook(
  workbookPath: string,
  expectedRowCount: number,
): ValidatedActualWorkbook
