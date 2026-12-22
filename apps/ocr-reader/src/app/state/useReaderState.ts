import { useCallback, useEffect, useReducer, useRef } from 'react'

import {
  isOCRError,
  isOCROrchestratorAbortError,
  type OCRBatchProgress,
  type OCREngineId,
  type OCRTask,
} from '@confidentscan/ocr-core'

import type { ReaderRecognitionPort } from '../../application/ports/ReaderRecognition.ts'
import { createReaderTasks } from '../../application/services/createReaderTasks.ts'
import { projectReaderRun } from '../../application/services/projectReaderRun.ts'
import type { ReaderRejectedFile } from '../../application/types/ReaderBatch.ts'
import type { ReaderViewController } from '../../application/types/ReaderViewController.ts'
import type { ReaderBatchProgress } from '../../application/types/ReaderRun.ts'
import {
  DEFAULT_READER_BATCH_ERROR,
  initialReaderState,
  readerReducer,
  type ReaderState,
} from './readerState.ts'

/**
 * Options that tune how the reader state accepts new files and runs recognition.
 */
export interface UseReaderStateOptions {
  /**
   * Narrow recognition port the controller drives.
   *
   * Required: the hook never creates an orchestrator or a worker on its own, so
   * the production composition root owns the service graph and a test can drive
   * the controller with a fake port that never loads a Web Worker.
   */
  readonly recognition: ReaderRecognitionPort

  /**
   * Upload service used to turn selected files into reader tasks.
   *
   * Defaults to the real `createReaderTasks` implementation. The override
   * exists so tests can exercise the controller without decoding real images.
   */
  readonly createTasks?: typeof createReaderTasks
}

/** Current reader state together with the callbacks that mutate it. */
export type ReaderStateController = ReaderState & ReaderViewController

/**
 * Own the neutral Reader scenario for the lifetime of the calling component.
 *
 * The hook keeps the accepted files and the rejected entries, the selected
 * engine and its lifecycle, the preprocessing choice, the phase and progress of
 * the current run, the aggregated result of the last run and the batch-wide
 * failure reason. It holds only neutral reader data and never creates a worker
 * or a service itself; the recognition port is supplied by the app-level
 * composition root and reused across re-renders.
 *
 * One run is active at a time. While a run is in flight the batch, the engine
 * and the settings are frozen, so a single run never mixes results produced
 * under two different configurations. A run captures an immutable ordered
 * snapshot of the current files and the engine and preprocessing settings when
 * it starts, always building fresh tasks without a previous `ocrDocument`, so a
 * repeat run re-recognizes the current batch instead of skipping work. Every
 * change to the composition, the engine or the settings invalidates the
 * aggregated result.
 *
 * Adding files is asynchronous and selections are processed one after another,
 * so the batch keeps the order in which the files were chosen. A generation
 * counter is bumped by {@link ReaderViewController.clear} and by unmount, and a
 * selection whose generation no longer matches is discarded instead of
 * repopulating the batch. A cancellation bumps the run token and releases the
 * worker, so stale progress and a stale result are ignored and the cancelled
 * run publishes nothing.
 *
 * Args:
 *   options: Required recognition port, plus an optional upload-service
 *     override for tests.
 *
 * Returns:
 *   The current {@link ReaderState} and the {@link ReaderViewController}
 *   callbacks.
 */
export function useReaderState(options: UseReaderStateOptions): ReaderStateController {
  const [state, dispatch] = useReducer(readerReducer, initialReaderState)
  const createTasksImpl = options.createTasks ?? createReaderTasks
  const recognition = options.recognition

  /** Whether the component is still mounted, so late promises are ignored. */
  const mountedRef = useRef(true)

  /**
   * Token of the current run.
   *
   * Bumped when a run starts and when a run is cancelled or the component
   * unmounts, so progress and results of a superseded run are dropped instead
   * of being applied to the current state.
   */
  const runTokenRef = useRef(0)

  /**
   * Whether a run is currently in flight.
   *
   * The reducer freezes the batch through the run phase, but the phase is
   * updated asynchronously, so two `start` calls in the same tick would both
   * observe the previous value. The ref is set synchronously to close that
   * window.
   */
  const activeRunRef = useRef(false)

  /**
   * Generation of the current batch.
   *
   * Incremented when the batch is cleared and when the component unmounts, so a
   * selection started before the clear is dropped instead of repopulating the
   * batch after it.
   */
  const generationRef = useRef(0)

  /** Tail of the queue that keeps overlapping selections in order. */
  const pendingRef = useRef<Promise<void>>(Promise.resolve())

  /**
   * Generation of the engine preload.
   *
   * Incremented whenever a different engine is selected and whenever a run
   * starts, so a late preload result never overwrites the status of the engine
   * the current run is using.
   */
  const engineGenerationRef = useRef(0)

  /**
   * Cleanup that must finish before the next run starts.
   *
   * A cancellation or a batch-wide failure releases the worker; the next run
   * awaits this promise so it never reuses a session that is still shutting
   * down.
   */
  const cleanupRef = useRef<Promise<void>>(Promise.resolve())

  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      generationRef.current += 1
      runTokenRef.current += 1
    }
  }, [])

  /** Whether a given run token still describes the current run. */
  const isCurrent = useCallback(
    (token: number): boolean => mountedRef.current && runTokenRef.current === token,
    [],
  )

  const addFiles = useCallback(
    (files: readonly File[]): void => {
      if (activeRunRef.current) {
        return
      }

      const generation = generationRef.current
      pendingRef.current = pendingRef.current.then(async () => {
        if (!mountedRef.current || generationRef.current !== generation) {
          return
        }

        try {
          const batch = await createTasksImpl(files)
          if (!mountedRef.current || generationRef.current !== generation) {
            return
          }

          dispatch({ type: 'addFiles', accepted: batch.accepted, rejected: batch.rejected })
        } catch {
          // An unexpected service failure leaves the batch untouched.
        }
      })
    },
    [createTasksImpl],
  )

  const removeFile = useCallback((fileId: string): void => {
    if (activeRunRef.current) {
      return
    }

    dispatch({ type: 'removeFile', fileId })
  }, [])

  const removeRejected = useCallback((rejectedFile: ReaderRejectedFile): void => {
    if (activeRunRef.current) {
      return
    }

    dispatch({ type: 'removeRejected', rejectedFile })
  }, [])

  const clear = useCallback((): void => {
    if (activeRunRef.current) {
      return
    }

    generationRef.current += 1
    dispatch({ type: 'clear' })
  }, [])

  const setPreprocessing = useCallback((enabled: boolean): void => {
    if (activeRunRef.current) {
      return
    }

    dispatch({ type: 'setPreprocessing', enabled })
  }, [])

  const setEngine = useCallback(
    (engineId: OCREngineId): void => {
      // Switching engines is blocked while a run is in flight, so a single run
      // never mixes results from two engines. Re-selecting the engine that is
      // already loaded or loading is a no-op, while an explicit selection of an
      // idle or failed engine must still load it.
      if (
        activeRunRef.current ||
        (engineId === state.engineId &&
          (state.engineStatus === 'ready' || state.engineStatus === 'initializing'))
      ) {
        return
      }

      const generation = engineGenerationRef.current + 1
      engineGenerationRef.current = generation
      dispatch({ type: 'setEngine', engineId })
      dispatch({ type: 'setEngineStatus', status: 'initializing', error: null })

      void recognition.initializeEngine(engineId).then(
        () => {
          if (engineGenerationRef.current === generation && mountedRef.current) {
            dispatch({ type: 'setEngineStatus', status: 'ready', error: null })
          }
        },
        (error: unknown) => {
          if (engineGenerationRef.current === generation && mountedRef.current) {
            dispatch({
              type: 'setEngineStatus',
              status: 'error',
              error: describeEngineError(error),
            })
          }
        },
      )
    },
    [recognition, state.engineId, state.engineStatus],
  )

  const runBatch = useCallback((): void => {
    if (activeRunRef.current) {
      return
    }

    const files = state.files
    if (files.length === 0) {
      return
    }

    // The engine and the preprocessing mode are captured now, so changing the
    // settings afterwards never affects the running batch.
    const engineId = state.engineId
    const preprocessingEnabled = state.preprocessingEnabled
    // Fresh tasks are built from the current files without a previous
    // `ocrDocument` or `ocrError`, so a repeat run recognizes the current batch
    // again instead of skipping it because of a stale result.
    const tasks: OCRTask[] = files.map((file) => ({ id: file.id, image: file.task.image }))

    const token = runTokenRef.current + 1
    runTokenRef.current = token
    activeRunRef.current = true
    // The run owns the engine now, so a late preload result must not overwrite
    // the status of the engine the run is using.
    engineGenerationRef.current += 1
    dispatch({ type: 'startRun', totalCount: tasks.length })
    if (state.engineStatus !== 'ready') {
      dispatch({ type: 'setEngineStatus', status: 'initializing', error: null })
    }

    void (async () => {
      try {
        // A previous cancellation may still be releasing the worker; wait for
        // it so the run starts from a clean session.
        await cleanupRef.current
        if (!isCurrent(token)) {
          return
        }

        const outcomes = await recognition.processTasks(tasks, {
          engineId,
          preprocessingEnabled,
          onProgress: (progress) => {
            if (!isCurrent(token)) {
              return
            }

            dispatch({ type: 'setProgress', progress: mapProgress(progress) })
          },
        })
        if (!isCurrent(token)) {
          return
        }

        dispatch({ type: 'setResult', result: projectReaderRun(tasks, outcomes) })
        dispatch({ type: 'setEngineStatus', status: 'ready', error: null })
      } catch (error) {
        if (!isCurrent(token)) {
          return
        }

        // A cancellation is not a failure: the run returns to idle without
        // publishing a result or an error.
        if (isOCROrchestratorAbortError(error)) {
          dispatch({ type: 'resetRun' })
          dispatch({ type: 'setEngineStatus', status: 'idle', error: null })
          return
        }

        // A batch-wide failure may have left the session in a broken state, so
        // the worker is released before the next run and the phase is moved out
        // of the in-flight one.
        dispatch({ type: 'setBatchError', message: describeBatchError(error) })
        cleanupRef.current = recognition.terminate()
        dispatch({ type: 'setEngineStatus', status: 'idle', error: null })
      } finally {
        if (isCurrent(token)) {
          activeRunRef.current = false
        }
      }
    })()
  }, [
    isCurrent,
    recognition,
    state.engineId,
    state.engineStatus,
    state.files,
    state.preprocessingEnabled,
  ])

  const cancel = useCallback((): void => {
    if (!activeRunRef.current) {
      return
    }

    activeRunRef.current = false
    // Invalidate the run token so stale progress and a stale result are
    // dropped, then release the worker. A cancelled run publishes no result.
    runTokenRef.current += 1
    dispatch({ type: 'resetRun' })
    dispatch({ type: 'setEngineStatus', status: 'idle', error: null })
    cleanupRef.current = recognition.terminate()
  }, [recognition])

  return {
    ...state,
    addFiles,
    removeFile,
    removeRejected,
    clear,
    setEngine,
    setPreprocessing,
    start: runBatch,
    cancel,
    retry: runBatch,
  }
}

/** Map a neutral batch progress event onto the reader progress model. */
function mapProgress(progress: OCRBatchProgress): ReaderBatchProgress {
  return {
    status: progress.status,
    progress: clampFraction(progress.progress),
    completedCount: progress.completedCount,
    totalCount: progress.totalCount,
    currentTaskId: progress.currentTaskId,
  }
}

/** Clamp a fraction to the closed range from 0 to 1. */
function clampFraction(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }

  return Math.min(1, Math.max(0, value))
}

/**
 * Build a human-readable message for a failed engine initialization.
 *
 * A structured OCR error is described through its message so the reason stays
 * stable and understandable; any other value is reduced to its message, falling
 * back to the generic batch-failure message when nothing useful is available.
 */
function describeEngineError(error: unknown): string {
  return describeError(error)
}

/**
 * Build a human-readable reason for a batch-wide failure.
 *
 * The neutral core reports a structured error, so its message is used when
 * present; any other value is reduced to its message, falling back to the
 * generic batch-failure message when nothing useful is available.
 */
function describeBatchError(error: unknown): string {
  return describeError(error)
}

/** Reduce an unknown thrown value to a non-empty, human-readable message. */
function describeError(error: unknown): string {
  if (isOCRError(error)) {
    const message = error.message.trim()
    return message.length > 0 ? message : DEFAULT_READER_BATCH_ERROR
  }

  const message = error instanceof Error ? error.message.trim() : String(error).trim()
  return message.length > 0 ? message : DEFAULT_READER_BATCH_ERROR
}
