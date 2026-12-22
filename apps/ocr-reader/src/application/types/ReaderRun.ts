/**
 * Lifecycle of a neutral Reader recognition run.
 *
 * The phases mirror the neutral `@confidentscan/ocr-core` batch phases and add the two
 * reader-owned boundaries: `idle` before a run has started (and again after a
 * run was cancelled, because a cancelled run publishes no result) and `failed`
 * for a batch-wide failure that prevented the whole batch from being
 * recognized. The type is deliberately free of UI, worker and medical concerns
 * so the controller and the view can share it.
 */
export const READER_BATCH_STATUSES = [
  'idle',
  'initializing',
  'recognizing',
  'completed',
  'failed',
] as const

/** Phase of a neutral Reader recognition run. */
export type ReaderBatchStatus = (typeof READER_BATCH_STATUSES)[number]

/**
 * Progress of the current recognition run.
 *
 * `progress` is the fraction of the batch that has been finished, in the closed
 * range from `0` to `1`. `completedCount` counts files that have been
 * processed, successfully or not, so the value only ever grows and the view
 * cannot get stuck after an individual failure. `currentTaskId` points at the
 * file being recognized right now, or `null` while the engine is initializing,
 * between files and after the batch has finished.
 */
export interface ReaderBatchProgress {
  /** Current phase of the run. */
  readonly status: ReaderBatchStatus

  /** Finished fraction of the batch in the range from 0 to 1. */
  readonly progress: number

  /** Number of files that have been processed, successfully or not. */
  readonly completedCount: number

  /** Total number of files in the batch. */
  readonly totalCount: number

  /** Identifier of the file being recognized, or `null`. */
  readonly currentTaskId: string | null
}

/** Progress shown before any recognition run has started. */
export const initialReaderBatchProgress: ReaderBatchProgress = {
  status: 'idle',
  progress: 0,
  completedCount: 0,
  totalCount: 0,
  currentTaskId: null,
}

/**
 * Check whether a run phase means a run is in flight.
 *
 * The batch is frozen — its files, engine and settings cannot change — while
 * the run is initializing or recognizing, so a single run never mixes results
 * produced under two different configurations.
 *
 * Args:
 *   status: Phase to check.
 *
 * Returns:
 *   `true` while a run is in flight.
 */
export function isReaderBatchRunning(status: ReaderBatchStatus): boolean {
  return status === 'initializing' || status === 'recognizing'
}
