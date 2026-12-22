import type { OCRDocument, OCRError } from '@confidentscan/ocr-core'

/**
 * Outcome of recognizing a single file.
 *
 * The status distinguishes the three reader-facing situations: `recognized`
 * carries a document with usable text, `empty` carries a recognized document
 * whose text is empty or whitespace-only (so the interface can report the
 * absence of text separately instead of showing an empty result), and `failed`
 * carries the structured reason the file could not be recognized. A file that
 * is not `failed` always keeps its full neutral {@link OCRDocument}, so no
 * recognized data is lost and its metadata is never mutated.
 */
export type ReaderFileStatus = 'recognized' | 'empty' | 'failed'

/** Per-file outcome of a recognition run. */
export interface ReaderFileResult {
  /** Identifier of the task the outcome belongs to. */
  readonly taskId: string

  /** Reader-facing outcome of the file. */
  readonly status: ReaderFileStatus

  /** Full neutral document, or `null` when the file failed. */
  readonly document: OCRDocument | null

  /** Structured reason the file failed, or `null` when it did not. */
  readonly error: OCRError | null
}

/**
 * Aggregated result of a recognition run.
 *
 * `files` keeps one outcome per input file, in the order the files were
 * selected, so the view can map an outcome back onto its file and render the
 * batch in a stable order even when individual files failed. Each outcome
 * carries the full neutral document of its own file and is addressed by the
 * unique task identifier, never by the file name, so two files that share a
 * name keep independent results. The recognized text is never concatenated
 * into a single shared string: the view derives the text of the file it shows
 * from that file's outcome alone, so switching files cannot mix results.
 */
export interface ReaderRunResult {
  /** Per-file outcomes, in the order the files were selected. */
  readonly files: readonly ReaderFileResult[]
}
