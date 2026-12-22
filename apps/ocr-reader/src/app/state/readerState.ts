import { type OCREngineId, type OCREngineStatus } from '@confidentscan/ocr-core'

import type {
  ReaderAcceptedImage,
  ReaderRejectedFile,
} from '../../application/types/ReaderBatch.ts'
import type { ReaderRunResult } from '../../application/types/ReaderResult.ts'
import {
  initialReaderBatchProgress,
  isReaderBatchRunning,
  type ReaderBatchProgress,
} from '../../application/types/ReaderRun.ts'
import {
  DEFAULT_READER_ENGINE_ID,
  DEFAULT_READER_PREPROCESSING_ENABLED,
} from '../../shared/config/readerDefaults.ts'
import { MAX_BATCH_SIZE } from '../../shared/config/upload.ts'

/**
 * Fallback text shown when a whole-batch failure carries no usable reason.
 *
 * The controller is expected to report a human-readable message with a batch
 * failure, but an unexpected rejection or an empty reason would otherwise leave
 * the view without any explanation.
 */
export const DEFAULT_READER_BATCH_ERROR =
  'Не удалось распознать пачку. Попробуйте запустить распознавание ещё раз.'

/**
 * In-memory state of the neutral Reader scenario.
 *
 * The state holds only neutral reader data: the accepted files and the rejected
 * entries, the selected engine and its lifecycle, the preprocessing choice, the
 * phase and progress of the current run, the aggregated result of the last run
 * and the batch-wide failure reason. It carries no medical model, no export
 * service and no presentation type, and it is discarded when the owning
 * component unmounts.
 */
export interface ReaderState {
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

  /** Whole-batch failure reason, or `null` when there is none. */
  readonly batchError: string | null

  /** Aggregated result of the last run, or `null` when there is none. */
  readonly result: ReaderRunResult | null
}

/** The empty state used before any file has been accepted. */
export const initialReaderState: ReaderState = {
  files: [],
  rejected: [],
  engineId: DEFAULT_READER_ENGINE_ID,
  engineStatus: 'idle',
  engineError: null,
  preprocessingEnabled: DEFAULT_READER_PREPROCESSING_ENABLED,
  batch: initialReaderBatchProgress,
  batchError: null,
  result: null,
}

/**
 * Actions that mutate the {@link ReaderState}.
 *
 * The batch owns both the accepted files and the rejected entries, so adding
 * appends to both lists at once and clearing resets both. Every action that
 * changes the batch composition, the engine or the settings invalidates the
 * aggregated result, so a result can never describe a configuration other than
 * the one it was produced with.
 */
export type ReaderAction =
  | {
      readonly type: 'addFiles'
      readonly accepted: readonly ReaderAcceptedImage[]
      readonly rejected: readonly ReaderRejectedFile[]
    }
  | { readonly type: 'removeFile'; readonly fileId: string }
  | { readonly type: 'removeRejected'; readonly rejectedFile: ReaderRejectedFile }
  | { readonly type: 'clear' }
  | { readonly type: 'setEngine'; readonly engineId: OCREngineId }
  | {
      readonly type: 'setEngineStatus'
      readonly status: OCREngineStatus
      readonly error?: string | null
    }
  | { readonly type: 'setPreprocessing'; readonly enabled: boolean }
  | { readonly type: 'startRun'; readonly totalCount: number }
  | { readonly type: 'setProgress'; readonly progress: ReaderBatchProgress }
  | { readonly type: 'setResult'; readonly result: ReaderRunResult }
  | { readonly type: 'setBatchError'; readonly message: string }
  | { readonly type: 'resetRun' }

/**
 * Reduce the reader state for a single action.
 *
 * Adding appends to the existing batch instead of replacing it, so selecting
 * files twice accumulates both selections. While a run is in flight the batch,
 * the engine and the settings are frozen: every action that would change them
 * is ignored, so a single run never mixes results produced under two different
 * configurations. Modifying the batch, the engine or the settings drops the
 * aggregated result and the batch-wide error, so neither can describe a
 * configuration that no longer exists. Unknown identifiers are ignored and
 * return the previous state unchanged, so the reducer stays referentially
 * stable when an action has no effect.
 *
 * Args:
 *   state: Current reader state.
 *   action: Action to apply.
 *
 * Returns:
 *   The next reader state. The previous state is returned unchanged when the
 *   action has no effect or the batch is frozen.
 */
export function readerReducer(state: ReaderState, action: ReaderAction): ReaderState {
  const running = isReaderBatchRunning(state.batch.status)

  switch (action.type) {
    case 'addFiles': {
      if (running) {
        return state
      }

      if (action.accepted.length === 0 && action.rejected.length === 0) {
        return state
      }

      // The upload service enforces its duplicate and batch-limit policy within
      // a single selection; the accumulated batch is known only here, so the
      // same policy is applied across selections as well. Without it a file
      // chosen twice would be accepted again and the batch could grow past the
      // limit, since the batch is the accumulated list of accepted images.
      const merged = applyAccumulatedBatchPolicy(state.files, action.accepted, action.rejected)
      return invalidate({
        ...state,
        files: merged.files,
        rejected: [...state.rejected, ...merged.rejected],
      })
    }

    case 'removeFile': {
      if (running) {
        return state
      }

      const files = state.files.filter((file) => file.id !== action.fileId)
      if (files.length === state.files.length) {
        return state
      }

      return invalidate({ ...state, files })
    }

    case 'removeRejected': {
      if (running) {
        return state
      }

      const targetKey = rejectedFileKey(action.rejectedFile)
      const index = state.rejected.findIndex((file) => rejectedFileKey(file) === targetKey)
      if (index === -1) {
        return state
      }

      const rejected = state.rejected.filter((_file, fileIndex) => fileIndex !== index)
      return invalidate({ ...state, rejected })
    }

    case 'clear': {
      if (running) {
        return state
      }

      if (
        state.files.length === 0 &&
        state.rejected.length === 0 &&
        state.result === null &&
        state.batchError === null
      ) {
        return state
      }

      return invalidate({ ...state, files: [], rejected: [] })
    }

    case 'setEngine': {
      if (running || state.engineId === action.engineId) {
        return state
      }

      return invalidate({
        ...state,
        engineId: action.engineId,
        engineStatus: 'idle',
        engineError: null,
      })
    }

    case 'setEngineStatus': {
      const error = action.error ?? null
      if (state.engineStatus === action.status && state.engineError === error) {
        return state
      }

      return { ...state, engineStatus: action.status, engineError: error }
    }

    case 'setPreprocessing': {
      if (running || state.preprocessingEnabled === action.enabled) {
        return state
      }

      return invalidate({ ...state, preprocessingEnabled: action.enabled })
    }

    case 'startRun': {
      if (state.batch.status === 'initializing' || state.batch.status === 'recognizing') {
        return state
      }

      return {
        ...state,
        batch: {
          status: 'initializing',
          progress: 0,
          completedCount: 0,
          totalCount: action.totalCount,
          currentTaskId: null,
        },
        batchError: null,
        result: null,
      }
    }

    case 'setProgress': {
      if (isSameProgress(state.batch, action.progress)) {
        return state
      }

      return { ...state, batch: action.progress }
    }

    case 'setResult': {
      return {
        ...state,
        result: action.result,
        batchError: null,
        batch: {
          status: 'completed',
          progress: 1,
          completedCount: action.result.files.length,
          totalCount: action.result.files.length,
          currentTaskId: null,
        },
      }
    }

    case 'setBatchError': {
      return {
        ...state,
        batchError: action.message,
        batch: {
          status: 'failed',
          progress: state.batch.progress,
          completedCount: state.batch.completedCount,
          totalCount: state.batch.totalCount,
          currentTaskId: null,
        },
      }
    }

    case 'resetRun': {
      if (state.batch.status === 'idle') {
        return state
      }

      return { ...state, batch: initialReaderBatchProgress }
    }
  }
}

/**
 * Drop the aggregated result and the batch-wide error of a changed batch.
 *
 * Any change to the composition, the engine or the settings makes the previous
 * result and failure stale, so both are cleared and the run phase returns to
 * idle. Keeping them would let the view show a result that no longer describes
 * the current configuration.
 */
function invalidate(state: ReaderState): ReaderState {
  return {
    ...state,
    batch: initialReaderBatchProgress,
    batchError: null,
    result: null,
  }
}

/** Check whether two progress values display exactly the same information. */
function isSameProgress(left: ReaderBatchProgress, right: ReaderBatchProgress): boolean {
  return (
    left.status === right.status &&
    left.progress === right.progress &&
    left.completedCount === right.completedCount &&
    left.totalCount === right.totalCount &&
    left.currentTaskId === right.currentTaskId
  )
}

/**
 * Build a stable key for a rejected entry.
 *
 * The key is derived from the fields that describe the rejection rather than
 * from the object identity, so a rejection can be removed even when the caller
 * passes an equivalent object instead of the exact instance that was stored.
 * The separator cannot appear in a file name, so distinct fields cannot
 * accidentally collide.
 */
function rejectedFileKey(file: ReaderRejectedFile): string {
  return `${file.fileName}\u0000${file.code}`
}

/**
 * Apply the accumulated duplicate and batch-limit policy to a selection.
 *
 * The upload service already applies its policy within one selection; this
 * helper extends it to the accumulated batch, which is known only once the
 * previous files and the new selection are combined. A file whose identity
 * (`name`, `size`, `lastModified`) matches an image already in the batch is
 * reported with the `duplicate_file` code, and a file that would push the batch
 * past {@link MAX_BATCH_SIZE} is reported with the `batch_limit_exceeded` code,
 * so the accumulated batch never exceeds the limit and never contains the same
 * image twice.
 *
 * The incoming selection is trusted to be internally consistent (the upload
 * service removes its own duplicates and caps its own overflow), so only the
 * accumulated identity set is built here. The order of the input selection is
 * preserved: accepted images are appended in the order they were provided.
 *
 * Args:
 *   existing: Images already accepted into the accumulated batch, in order.
 *   incoming: Newly accepted images of the current selection, in order.
 *   incomingRejected: Files already rejected within the current selection.
 *
 * Returns:
 *   The accumulated files and the rejections introduced by the policy, with the
 *   incoming rejections kept in front of the new ones.
 */
function applyAccumulatedBatchPolicy(
  existing: readonly ReaderAcceptedImage[],
  incoming: readonly ReaderAcceptedImage[],
  incomingRejected: readonly ReaderRejectedFile[],
): {
  readonly files: readonly ReaderAcceptedImage[]
  readonly rejected: readonly ReaderRejectedFile[]
} {
  const files = [...existing]
  const rejected = [...incomingRejected]
  const seenIdentities = new Set(existing.map(acceptedImageIdentity))

  for (const image of incoming) {
    if (files.length >= MAX_BATCH_SIZE) {
      rejected.push({ fileName: image.name, code: 'batch_limit_exceeded' })
      continue
    }

    const identity = acceptedImageIdentity(image)
    if (seenIdentities.has(identity)) {
      rejected.push({ fileName: image.name, code: 'duplicate_file' })
      continue
    }

    seenIdentities.add(identity)
    files.push(image)
  }

  return { files, rejected }
}

/**
 * Build the identity key of an accepted image.
 *
 * The key mirrors the duplicate policy of the upload service: two files with
 * the same name, size and last-modified timestamp are the same file. The
 * separator cannot appear in a file name, so distinct fields cannot
 * accidentally collide.
 */
function acceptedImageIdentity(image: ReaderAcceptedImage): string {
  return `${image.name}\u0000${image.size}\u0000${image.lastModified}`
}
