/**
 * Application port for the neutral OCR orchestration.
 *
 * The Medical Parser batch pipeline only needs to recognize a set of documents
 * sequentially, to load the selected engine ahead of a run and to release the
 * engine once the batch is done. It depends on this narrow contract instead of
 * the concrete main-thread adapter, so the application layer never imports the
 * infrastructure that owns the Web Worker and the concrete worker factory.
 *
 * The contract lives in its own module (rather than next to a service) so every
 * consumer and test can depend on the operation without pulling in an
 * implementation that would reach the worker entry point.
 */

import type { Document } from '@/domain/document/Document.ts'
import type { OCREngineId, OCRProgressCallback } from '@confidentscan/ocr-core'

/**
 * Logical phases of a batch OCR run.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the available phases can also be inspected at runtime.
 */
export const OCR_BATCH_STATUSES = ['initializing', 'recognizing', 'completed'] as const

/** Phase of a batch OCR run. */
export type OCRBatchStatus = (typeof OCR_BATCH_STATUSES)[number]

/**
 * Progress of a batch OCR run.
 *
 * `progress` is the fraction of the batch that has been finished, in the closed
 * range from `0` to `1`, so the UI can render a single bar without knowing how
 * many documents were recognized in total. `currentDocumentId` points at the
 * document that is being recognized right now, or `null` while the engine is
 * initializing, between documents and after the batch has finished.
 */
export interface OCRBatchProgress {
  /** Current phase of the batch run. */
  readonly status: OCRBatchStatus

  /** Finished fraction of the batch in the range from 0 to 1. */
  readonly progress: number

  /** Number of documents that have been processed, successfully or not. */
  readonly completedCount: number

  /** Total number of documents in the batch. */
  readonly totalCount: number

  /** Identifier of the document being recognized, or `null`. */
  readonly currentDocumentId: string | null
}

/** Callback invoked whenever the progress of a batch OCR run changes. */
export type OCRBatchProgressCallback = (progress: OCRBatchProgress) => void

/** Options that tune a single {@link BatchOCROrchestrator.processDocuments} call. */
export interface ProcessDocumentsOptions {
  /** Callback receiving the progress of the whole batch. */
  readonly onProgress?: OCRBatchProgressCallback

  /**
   * Identifier of the OCR engine used for this run.
   *
   * The value is captured when {@link BatchOCROrchestrator.processDocuments} is
   * called, so switching the engine afterwards never affects a batch that is
   * already in flight and a single batch never mixes results from two engines.
   * When omitted, the default engine is used.
   */
  readonly engineId?: OCREngineId

  /**
   * Whether image preprocessing runs before each recognition of the batch.
   *
   * The value is applied to every document of the run and is captured when
   * {@link BatchOCROrchestrator.processDocuments} is called, so switching the
   * mode afterwards never affects documents that are already in flight.
   */
  readonly preprocessingEnabled?: boolean
}

/**
 * OCR engine used by the batch pipeline.
 *
 * The contract only requires recognizing a set of documents sequentially and
 * releasing the engine once the batch is done, so a caller can drive it with a
 * fake orchestrator that never loads a real engine.
 */
export interface BatchOCROrchestrator {
  /**
   * Load the OCR engine and its language data.
   *
   * Optional so that a fake orchestrator that never loads a real engine can
   * omit it; when absent the caller treats the engine as immediately ready.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  initializeEngine?(engineId: OCREngineId, onProgress?: OCRProgressCallback): Promise<void>

  /**
   * Recognize a batch of documents sequentially.
   *
   * Args:
   *   documents: Documents to recognize, in selection order.
   *   options: Optional progress callback, per-run preprocessing mode and
   *     engine selection for the recognition.
   *
   * Returns:
   *   The updated documents in the same order, with the recognition result and
   *   status filled in.
   */
  processDocuments(
    documents: readonly Document[],
    options?: ProcessDocumentsOptions,
  ): Promise<readonly Document[]>

  /**
   * Release the OCR engine and stop the worker.
   *
   * Returns:
   *   A promise that resolves once the shutdown request has been handed over.
   */
  terminate(): Promise<void>
}
