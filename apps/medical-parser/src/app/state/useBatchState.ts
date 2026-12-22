import { useCallback, useReducer, useRef } from 'react'

import type {
  BatchProcessingProgress,
  BatchProcessor,
} from '@/application/services/BatchProcessingService.ts'
import { createDocuments } from '@/application/services/DocumentService.ts'
import {
  batchReducer,
  DEFAULT_PROCESSING_ERROR_MESSAGE,
  initialBatchState,
  type BatchState,
} from '@/app/state/batchState.ts'
import {
  initialProcessingProgressState,
  processingProgressReducer,
} from '@/app/state/processingProgressState.ts'
import { MEDICAL_OCR_ENGINE_ID, MEDICAL_PREPROCESSING_ENABLED } from '@/shared/config/ocr.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

/** Options that tune how the batch state accepts new files. */
export interface UseBatchStateOptions {
  /**
   * Batch processor that recognizes and analyzes the batch.
   *
   * Required: the hook never creates a processor on its own, so the production
   * composition root owns the service graph and a test can drive the state
   * layer with a fake processor that never loads a Web Worker.
   */
  readonly batchProcessor: BatchProcessor

  /**
   * Upload service used to turn selected files into documents.
   *
   * Defaults to the real IMG-03 implementation. The override exists so tests
   * can exercise the state layer without decoding real images.
   */
  readonly createDocuments?: typeof createDocuments
}

/**
 * Actions exposed by {@link useBatchState}.
 *
 * They mirror the operations described by the batch state and can be passed
 * straight to presentational components.
 */
export interface BatchStateActions {
  /**
   * Accept a new selection of files and append it to the current batch.
   *
   * The files are turned into documents by the upload service, so duplicates
   * and validation errors are reported exactly as the service decides them.
   * The call is fire-and-forget: the result is applied when the service
   * resolves, and an unexpected failure leaves the batch untouched.
   */
  readonly addFiles: (files: readonly File[]) => void

  /** Remove a single accepted document by its identifier. */
  readonly removeDocument: (documentId: string) => void

  /** Remove a single rejected file entry. */
  readonly removeRejected: (rejectedFile: RejectedFile) => void

  /**
   * Drop the whole batch, releasing both the accepted documents and the
   * rejected files so no stale rejection reason is left behind.
   */
  readonly clearBatch: () => void

  /** Freeze or unfreeze the batch before processing starts. */
  readonly setProcessingStarted: (isProcessingStarted: boolean) => void

  /**
   * Switch the layout source used for the current batch.
   *
   * When `true` the recognition keeps the built-in Tesseract layout; when
   * `false` (the default) the text layout is reconstructed geometrically. The
   * flag is a user choice, so it is kept across batch edits and runs.
   */
  readonly setLayoutMode: (enabled: boolean) => void

  /**
   * Process the current batch through OCR and structural analysis.
   *
   * The batch is frozen for the duration of the run, the service publishes its
   * progress through {@link BatchStateController.processingProgress}, and the
   * resulting job is stored in the batch state once the run finishes. The batch
   * is unfrozen again as soon as the run settles — on success, on a failed job
   * or on an unexpected rejection — so the user can edit the batch or start
   * another run. A whole-batch failure is published through
   * {@link BatchState.processingError}; a run that succeeds (even with failed
   * documents) clears it again. The call is a no-op while the batch is already
   * being processed or when it is empty. The current preprocessing mode is
   * fixed by the application: the run always asks for PaddleOCR with image
   * preprocessing enabled, so the recognition never depends on a user choice, a
   * previous run or a cleared batch. The layout mode chosen by the user is
   * captured and forwarded, so switching it while the run is in flight does not
   * affect the running run.
   */
  readonly startProcessing: () => void

  /**
   * Cancel the processing run that is currently in flight.
   *
   * The service is asked to stop and release its worker, the batch is unfrozen
   * again and the progress returns to its idle value. The batch itself is kept
   * untouched: the partial results of the interrupted run are discarded so the
   * user can start the whole batch again from a clean state. The call is a
   * no-op when no run is in flight, so it is safe to call more than once.
   */
  readonly cancelProcessing: () => void
}

/** Current batch state together with the actions that mutate it. */
export type BatchStateController = BatchState &
  BatchStateActions & {
    /** Progress of the current processing run, or `null` before one started. */
    readonly processingProgress: BatchProcessingProgress | null
  }

/**
 * Keep the current image batch in React state.
 *
 * The hook owns the batch for the lifetime of the calling component. No data
 * is written to persistent storage and no object URL is created, so the only
 * references to the uploaded blobs are the documents themselves; unmounting
 * the component or clearing the batch drops them.
 *
 * Adding files is asynchronous, so the hook guards against a selection that
 * resolves after the batch has been cleared: a generation counter is bumped by
 * {@link BatchStateActions.clearBatch}, and a result whose generation no longer
 * matches is discarded instead of repopulating the batch. Selections are also
 * processed one after another so the batch keeps the order in which the user
 * chose the files.
 *
 * The processor is supplied by the caller (typically the app-level composition
 * root), so the hook never builds a production service itself and the same
 * instance is reused across re-renders.
 *
 * Args:
 *   options: Required processor, plus an optional upload-service override for
 *     tests.
 *
 * Returns:
 *   The current {@link BatchState} and the {@link BatchStateActions}.
 */
export function useBatchState(options: UseBatchStateOptions): BatchStateController {
  const [state, dispatch] = useReducer(batchReducer, initialBatchState)
  const createDocumentsImpl = options.createDocuments ?? createDocuments
  const batchProcessor = options.batchProcessor
  const [processingProgress, dispatchProgress] = useReducer(
    processingProgressReducer,
    initialProcessingProgressState,
  )
  const isProcessingStarted = state.isProcessingStarted
  const documents = state.documents
  const nativeLayoutEnabled = state.layoutMode

  /**
   * Publish the progress of the current run.
   *
   * The reducer keeps the reference stable when an event does not change any
   * displayed value, so React skips the re-render for the repeated events the
   * service emits between documents.
   */
  const publishProgress = useCallback((progress: BatchProcessingProgress): void => {
    dispatchProgress({ type: 'publish', progress })
  }, [])

  /**
   * Whether a processing run is currently in flight.
   *
   * The batch is frozen through {@link BatchState.isProcessingStarted}, but the
   * reducer updates that flag asynchronously, so two `startProcessing` calls in
   * the same tick would both observe the previous value. The ref is set
   * synchronously to close that window.
   */
  const isProcessingRef = useRef(false)

  /**
   * Whether the in-flight run was cancelled by the user.
   *
   * The flag is set synchronously by {@link BatchStateActions.cancelProcessing}
   * and read once the run settles, so the partial job of a cancelled run is not
   * applied and the batch is unfrozen instead.
   */
  const cancelledRef = useRef(false)

  /**
   * Generation of the current batch. Incremented whenever the batch is
   * cleared, so results from selections started before the clear are dropped.
   */
  const generationRef = useRef(0)

  /** Tail of the queue that keeps overlapping selections in order. */
  const pendingRef = useRef<Promise<void>>(Promise.resolve())

  const addFiles = useCallback(
    (files: readonly File[]): void => {
      // While the batch is frozen, decoding would be wasted: the reducer would
      // discard the result anyway.
      if (isProcessingStarted) {
        return
      }

      const generation = generationRef.current
      pendingRef.current = pendingRef.current.then(async () => {
        if (generationRef.current !== generation) {
          return
        }

        try {
          const result = await createDocumentsImpl(files)
          if (generationRef.current !== generation) {
            return
          }

          dispatch({ type: 'addFiles', documents: result.documents, rejected: result.rejected })
        } catch {
          // An unexpected service failure leaves the batch untouched.
        }
      })
    },
    [createDocumentsImpl, isProcessingStarted],
  )

  const removeDocument = useCallback((documentId: string): void => {
    dispatch({ type: 'removeDocument', documentId })
  }, [])

  const removeRejected = useCallback((rejectedFile: RejectedFile): void => {
    dispatch({ type: 'removeRejected', rejectedFile })
  }, [])

  const clearBatch = useCallback((): void => {
    generationRef.current += 1
    dispatch({ type: 'clearBatch' })
  }, [])

  const setProcessingStarted = useCallback((isProcessingStarted: boolean): void => {
    dispatch({ type: 'setProcessingStarted', isProcessingStarted })
  }, [])

  const setLayoutMode = useCallback((enabled: boolean): void => {
    dispatch({ type: 'setLayoutMode', enabled })
  }, [])

  const startProcessing = useCallback((): void => {
    if (isProcessingStarted || isProcessingRef.current || documents.length === 0) {
      return
    }

    isProcessingRef.current = true
    cancelledRef.current = false
    dispatch({ type: 'setProcessingStarted', isProcessingStarted: true })
    // A new run always starts from a clean error state, so a message left over
    // from a previous failure never describes the run that is starting.
    dispatch({ type: 'setProcessingError', message: null })
    dispatchProgress({ type: 'reset' })

    const run = async (): Promise<void> => {
      try {
        const job = await batchProcessor.process(documents, {
          onProgress: publishProgress,
          // The recognition settings are fixed by the application and passed
          // on every run, so they never depend on a user choice, a previous run
          // or a cleared batch.
          preprocessingEnabled: MEDICAL_PREPROCESSING_ENABLED,
          // The user chooses between the geometric reconstruction and the
          // native Tesseract segmentation; the boolean toggle maps onto the
          // layout mode understood by the processing service.
          layoutMode: nativeLayoutEnabled ? 'tesseract' : 'geometric',
          engineId: MEDICAL_OCR_ENGINE_ID,
        })
        // A cancelled run leaves the batch untouched, so its partial job is
        // not applied and the whole batch can be started again from scratch.
        if (!cancelledRef.current) {
          dispatch({ type: 'setJob', job })
        }
      } catch {
        // The service reports per-document failures inside the job and never
        // rejects for them, so a rejection means the whole run could not be
        // carried out. The batch is left as is, the progress is moved out of
        // the in-flight phase and a general error is surfaced to the user. A
        // cancellation is not a failure, so it is not reported as one.
        if (!cancelledRef.current) {
          dispatchProgress({ type: 'fail' })
          dispatch({ type: 'setProcessingError', message: DEFAULT_PROCESSING_ERROR_MESSAGE })
        }
      } finally {
        isProcessingRef.current = false
        if (cancelledRef.current) {
          cancelledRef.current = false
          dispatchProgress({ type: 'reset' })
        }
        dispatch({ type: 'setProcessingStarted', isProcessingStarted: false })
      }
    }

    void run()
  }, [batchProcessor, documents, isProcessingStarted, nativeLayoutEnabled, publishProgress])

  const cancelProcessing = useCallback((): void => {
    if (!isProcessingRef.current) {
      return
    }

    cancelledRef.current = true
    batchProcessor.cancel()
  }, [batchProcessor])

  return {
    ...state,
    processingProgress,
    addFiles,
    removeDocument,
    removeRejected,
    clearBatch,
    setProcessingStarted,
    setLayoutMode,
    startProcessing,
    cancelProcessing,
  }
}
