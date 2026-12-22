import type { OCREngineId, OCREngineStatus } from '@confidentscan/ocr-core'

import type { ReaderAcceptedImage, ReaderRejectedFile } from './ReaderBatch.ts'
import type { ReaderRunResult } from './ReaderResult.ts'
import type { ReaderBatchProgress } from './ReaderRun.ts'

/**
 * Structural view controller the recognition page renders.
 *
 * The type describes only ready neutral data and the callbacks the page
 * triggers: the accepted files and the rejected entries, the selected engine
 * and its lifecycle, the preprocessing choice, the batch phase and progress,
 * the aggregated result of the last run and the batch-wide failure reason. It
 * carries no medical model, no export service and no presentation type, so the
 * presentation layer can depend on it without importing the app-level state
 * hook, and the app-level controller returned by the state hook satisfies it
 * structurally.
 *
 * The page never builds a service itself: it triggers these callbacks and the
 * owning app session performs the recognition. A clipboard or other
 * browser-facing adapter is the page's own narrow dependency and is not part of
 * this contract.
 */
export interface ReaderViewController {
  /** Accepted images of the current batch, in selection order. */
  readonly files: readonly ReaderAcceptedImage[]

  /** Files rejected while accepting the current batch, with their reasons. */
  readonly rejected: readonly ReaderRejectedFile[]

  /** Identifier of the selected OCR engine. */
  readonly engineId: OCREngineId

  /** Lifecycle state of the selected engine. */
  readonly engineStatus: OCREngineStatus

  /** Human-readable reason the engine could not be initialized, or `null`. */
  readonly engineError: string | null

  /** Whether image preprocessing runs before OCR for the next run. */
  readonly preprocessingEnabled: boolean

  /** Phase and progress of the current run. */
  readonly batch: ReaderBatchProgress

  /** Aggregated result of the last run, or `null` when there is none. */
  readonly result: ReaderRunResult | null

  /** Whole-batch failure reason, or `null` when there is none. */
  readonly batchError: string | null

  /** Accept a new selection of files and append it to the current batch. */
  readonly addFiles: (files: readonly File[]) => void

  /** Remove a single accepted file by its identifier. */
  readonly removeFile: (fileId: string) => void

  /** Remove a single rejected entry. */
  readonly removeRejected: (rejectedFile: ReaderRejectedFile) => void

  /** Drop the whole batch, releasing accepted files and rejections. */
  readonly clear: () => void

  /** Select the OCR engine used for subsequent runs. */
  readonly setEngine: (engineId: OCREngineId) => void

  /** Turn image preprocessing before OCR on or off for subsequent runs. */
  readonly setPreprocessing: (enabled: boolean) => void

  /** Start recognizing the current batch. */
  readonly start: () => void

  /** Cancel the run that is currently in flight. */
  readonly cancel: () => void

  /** Recognize the current batch again, for example after a failure. */
  readonly retry: () => void
}
