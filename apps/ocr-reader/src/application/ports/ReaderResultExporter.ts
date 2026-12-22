import type { ReaderAcceptedImage } from '../types/ReaderBatch.ts'
import type { ReaderRunResult } from '../types/ReaderResult.ts'

/**
 * Reason a reader result export could not be produced.
 *
 * The codes are language-independent so the presentation layer can adapt them
 * to localized text. `unresolved_file_name` means a result could not be matched
 * back to an accepted image, `cell_too_long` and `too_many_line_breaks` mean a
 * value would not fit an Excel cell, and `generation_failed` means the workbook
 * itself could not be serialized.
 */
export type ReaderResultExportErrorCode =
  'unresolved_file_name' | 'cell_too_long' | 'too_many_line_breaks' | 'generation_failed'

/** A workbook that was produced successfully. */
export interface ReaderResultExportSuccess {
  /** Discriminant of a successful export. */
  readonly ok: true

  /** The generated `.xlsx` container, ready to be downloaded. */
  readonly blob: Blob
}

/** A workbook that could not be produced, with the reason and the offending file. */
export interface ReaderResultExportFailure {
  /** Discriminant of a failed export. */
  readonly ok: false

  /** Machine-readable reason the export failed. */
  readonly code: ReaderResultExportErrorCode

  /**
   * Name of the file the failure refers to, or `null` when no single file can
   * be blamed (an unresolved link or a workbook-wide failure).
   */
  readonly fileName: string | null
}

/** Outcome of an attempt to build the reader result workbook. */
export type ReaderResultExportOutcome = ReaderResultExportSuccess | ReaderResultExportFailure

/**
 * Application port that builds the single `.xlsx` workbook of a reader batch.
 *
 * The port separates the workbook formation from the browser download: the
 * concrete implementation lives in the infrastructure layer and produces the
 * binary container in memory, while the presentation layer only decides when to
 * offer the file to the user. A test can therefore read the produced workbook
 * without triggering any download dialog.
 */
export interface ReaderResultExporter {
  /**
   * Build the `.xlsx` workbook of the given batch result.
   *
   * Args:
   *   result: Result of the last run whose files are exported.
   *   files: Accepted images of the batch, used to resolve file names.
   *
   * Returns:
   *   A promise resolving to the generated `.xlsx` container or the reason the
   *   export could not be produced. The promise never rejects for a validation
   *   failure; it only rejects when the caller is unmounted mid-flight.
   */
  toBlob(
    result: ReaderRunResult,
    files: readonly ReaderAcceptedImage[],
  ): Promise<ReaderResultExportOutcome>
}
