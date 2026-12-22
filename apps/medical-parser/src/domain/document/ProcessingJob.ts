import type { Document } from '@/domain/document/Document.ts'
import { isLayoutMode, type LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import type { ExtractionSnapshot } from '@/domain/extraction/ExtractionSnapshot.ts'

/**
 * Lifecycle statuses of a {@link ProcessingJob}.
 *
 * Declared as a constant tuple so that the matching union type can be derived
 * from it and the available statuses can also be inspected at runtime.
 */
export const PROCESSING_JOB_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const

/** Lifecycle status of a {@link ProcessingJob}. */
export type ProcessingJobStatus = (typeof PROCESSING_JOB_STATUSES)[number]

/** Statuses of a single document result inside a {@link ProcessingJob}. */
export const PROCESSING_JOB_RESULT_STATUSES = ['completed', 'failed'] as const

/** Status of a single document result inside a {@link ProcessingJob}. */
export type ProcessingJobResultStatus = (typeof PROCESSING_JOB_RESULT_STATUSES)[number]

/**
 * Outcome of processing a single {@link Document} inside a job.
 *
 * A `completed` result carries the structured {@link ExtractionResult}, whose
 * fields are unsuccessful when the corresponding value could not be extracted.
 * A `failed` result carries a human-readable `errorMessage` together with a
 * typed upstream-failure {@link ExtractionResult}, so the export stage always
 * finds one row per document and never has to special-case a failure. A job can
 * therefore continue after an individual document fails.
 */
export interface ProcessingJobResult {
  /** Identifier of the document this result belongs to. */
  readonly documentId: string

  /** Whether processing of the document succeeded or failed. */
  readonly status: ProcessingJobResultStatus

  /**
   * Structured extraction result of the document.
   *
   * A `completed` result carries the typed outcome of every field, with an
   * unsuccessful field result for every field that was missing or could not be
   * unambiguously recognized. A `failed` result carries a typed
   * upstream-failure result so the export stage still emits a row for it. The
   * document and its result reference the very same value within a finished run.
   */
  readonly extractionResult?: ExtractionResult

  /**
   * Detail snapshot of the extraction that produced {@link extractionResult}.
   *
   * Produced by the same extraction run as the result and stored next to it, so
   * the diagnostic report describes how each value was obtained without
   * running the extractors again. Absent for a result whose run stopped before
   * the extraction could run.
   */
  readonly extractionSnapshot?: ExtractionSnapshot

  /** Failure explanation, present when the result is `failed`. */
  readonly errorMessage?: string
}

/**
 * Aggregated counts over the results of a {@link ProcessingJob}.
 *
 * `total` is the number of processed documents, `completed` and `failed` sum
 * up to it. This is a projection of {@link ProcessingJobResult}s and contains
 * no references back to the documents.
 */
export interface ProcessingJobSummary {
  /** Total number of document results. */
  readonly total: number

  /** Number of successfully processed documents. */
  readonly completed: number

  /** Number of documents that failed processing. */
  readonly failed: number
}

/**
 * A batch processing job over a set of documents.
 *
 * A job owns the {@link Document}s selected for one run together with their
 * processing status and the results accumulated for them so far. The job keeps
 * the documents in selection order and never reorders them, so the export stage
 * can rely on a stable order.
 */
export interface ProcessingJob {
  /** Stable identifier of the job. */
  readonly id: string

  /** Documents selected for processing, in selection order. */
  readonly documents: readonly Document[]

  /** Current status of the job in the batch pipeline. */
  readonly status: ProcessingJobStatus

  /** Results accumulated for the documents so far, in selection order. */
  readonly results: readonly ProcessingJobResult[]

  /**
   * Reason the whole job could not run, with a human-readable message.
   *
   * Set together with the `failed` status when the batch cannot be processed at
   * all (for example when the OCR engine cannot be initialized). A failure of
   * an individual document is reported in its {@link ProcessingJobResult}
   * instead and never sets this field.
   */
  readonly errorMessage?: string

  /**
   * Whether image preprocessing was applied before OCR for this run.
   *
   * The value is captured once when the run starts and applies to every
   * document of the job, so it describes the mode the whole run actually used
   * rather than the current user setting. When omitted, the mode was not
   * recorded for the job.
   */
  readonly preprocessingEnabled?: boolean

  /**
   * Layout source used to reconstruct the document structure for this run.
   *
   * The value is captured once when the run starts and applies to every
   * document of the job, so it describes the mode the whole run actually used
   * rather than the current user setting. When omitted, the mode was not
   * recorded for the job.
   */
  readonly layoutMode?: LayoutMode
}

/**
 * Check whether a value is a known processing job status.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link PROCESSING_JOB_STATUSES}.
 */
export function isProcessingJobStatus(value: unknown): value is ProcessingJobStatus {
  return typeof value === 'string' && (PROCESSING_JOB_STATUSES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a known processing job result status.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link PROCESSING_JOB_RESULT_STATUSES}.
 */
export function isProcessingJobResultStatus(value: unknown): value is ProcessingJobResultStatus {
  return (
    typeof value === 'string' &&
    (PROCESSING_JOB_RESULT_STATUSES as readonly string[]).includes(value)
  )
}

/**
 * Check whether a value is a well-formed {@link ProcessingJobResult}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries a document identifier and a known result
 *   status.
 */
export function isProcessingJobResult(value: unknown): value is ProcessingJobResult {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly documentId?: unknown
    readonly status?: unknown
  }

  return typeof candidate.documentId === 'string' && isProcessingJobResultStatus(candidate.status)
}

/**
 * Check whether a value is a well-formed {@link ProcessingJob}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries an identifier, a list of documents, a known
 *   status and a list of results.
 */
export function isProcessingJob(value: unknown): value is ProcessingJob {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly id?: unknown
    readonly documents?: unknown
    readonly status?: unknown
    readonly results?: unknown
    readonly errorMessage?: unknown
    readonly preprocessingEnabled?: unknown
    readonly layoutMode?: unknown
  }

  return (
    typeof candidate.id === 'string' &&
    Array.isArray(candidate.documents) &&
    isProcessingJobStatus(candidate.status) &&
    Array.isArray(candidate.results) &&
    (candidate.results as readonly unknown[]).every(isProcessingJobResult) &&
    (candidate.errorMessage === undefined || typeof candidate.errorMessage === 'string') &&
    (candidate.preprocessingEnabled === undefined ||
      typeof candidate.preprocessingEnabled === 'boolean') &&
    (candidate.layoutMode === undefined || isLayoutMode(candidate.layoutMode))
  )
}

/**
 * Aggregate the results of a job into a summary of counts.
 *
 * The helper is pure and does not mutate its input, so it can be used both
 * while a job is running and after it finishes. An empty result list yields a
 * summary with all counts equal to zero.
 *
 * Args:
 *   results: Document results accumulated by a job.
 *
 * Returns:
 *   A {@link ProcessingJobSummary} with the total, completed and failed counts.
 */
export function summarizeProcessingJob(
  results: readonly ProcessingJobResult[],
): ProcessingJobSummary {
  let completed = 0
  let failed = 0

  for (const result of results) {
    if (result.status === 'completed') {
      completed += 1
    } else {
      failed += 1
    }
  }

  return { total: results.length, completed, failed }
}
