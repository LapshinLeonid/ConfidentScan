import type { BatchProcessingProgress } from '@/application/services/BatchProcessingService.ts'

/**
 * Progress of the current processing run.
 *
 * The value is the last event published by the batch processing service, or
 * `null` before the first run has started. Keeping the raw service event (and
 * not a derived view) makes this the single source of truth the presentation
 * layer reads.
 */
export type ProcessingProgressState = BatchProcessingProgress | null

/** Progress shown before any processing run has started. */
export const initialProcessingProgressState: ProcessingProgressState = null

/**
 * Actions that mutate the {@link ProcessingProgressState}.
 *
 * `publish` carries the raw event published by the batch processing service
 * and `reset` returns the state to {@link initialProcessingProgressState} so a
 * new run starts from a clean slate.
 * `fail` marks the run as interrupted without a service event, which is how an
 * unexpected rejection of the service is reflected in the interface.
 */
export type ProcessingProgressAction =
  | { readonly type: 'publish'; readonly progress: BatchProcessingProgress }
  | { readonly type: 'fail' }
  | { readonly type: 'reset' }

/**
 * Reduce the processing progress for a single action.
 *
 * The reducer is referentially stable: the service can publish several events
 * with identical values for one document, and returning the previous object
 * lets React skip the re-render. The fraction is clamped to the closed range
 * from `0` to `1` defensively, because the value reported by the service is not
 * trusted to stay in range.
 *
 * `fail` keeps the last known counts but moves the phase to `failed`, so the
 * interface stops showing an in-flight phase after the service rejected. When
 * no event has been published yet, a minimal `failed` progress is produced so
 * the phase is still visible.
 *
 * Args:
 *   state: Current processing progress.
 *   action: Action to apply.
 *
 * Returns:
 *   The next progress, or the previous one when nothing changed.
 */
export function processingProgressReducer(
  state: ProcessingProgressState,
  action: ProcessingProgressAction,
): ProcessingProgressState {
  switch (action.type) {
    case 'publish': {
      const next = clampProgress(action.progress)
      return isSameProgress(state, next) ? state : next
    }

    case 'fail': {
      if (state !== null && state.phase === 'failed') {
        return state
      }

      const base: BatchProcessingProgress = state ?? {
        phase: 'failed',
        progress: 0,
        completedCount: 0,
        totalCount: 0,
        succeededCount: 0,
        failedCount: 0,
        currentDocumentId: null,
      }

      return { ...base, phase: 'failed', currentDocumentId: null }
    }

    case 'reset': {
      return state === null ? state : null
    }
  }
}

/**
 * Clamp the fraction of a progress event.
 *
 * Args:
 *   progress: Event published by the batch processing service.
 *
 * Returns:
 *   The same event when its fraction is already in range, or a copy with the
 *   fraction clamped to the closed range from `0` to `1`.
 */
function clampProgress(progress: BatchProcessingProgress): BatchProcessingProgress {
  const clamped = clampFraction(progress.progress)
  return clamped === progress.progress ? progress : { ...progress, progress: clamped }
}

/** Clamp a fraction to the closed range from 0 to 1. */
function clampFraction(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }

  return Math.min(1, Math.max(0, value))
}

/** Check whether two progress values display exactly the same information. */
function isSameProgress(left: ProcessingProgressState, right: ProcessingProgressState): boolean {
  if (left === null || right === null) {
    return left === right
  }

  return (
    left.phase === right.phase &&
    left.progress === right.progress &&
    left.completedCount === right.completedCount &&
    left.totalCount === right.totalCount &&
    left.succeededCount === right.succeededCount &&
    left.failedCount === right.failedCount &&
    left.currentDocumentId === right.currentDocumentId
  )
}
