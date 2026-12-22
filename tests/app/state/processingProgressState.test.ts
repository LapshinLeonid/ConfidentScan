import { describe, expect, it } from 'vitest'

import type { BatchProcessingProgress } from '@/application/services/BatchProcessingService.ts'
import {
  initialProcessingProgressState,
  processingProgressReducer,
  type ProcessingProgressState,
} from '@/app/state/processingProgressState.ts'

/** Build a batch processing progress event with sensible defaults. */
function progress(overrides: Partial<BatchProcessingProgress> = {}): BatchProcessingProgress {
  return {
    phase: 'recognizing',
    progress: 0,
    completedCount: 0,
    totalCount: 2,
    succeededCount: 0,
    failedCount: 0,
    currentDocumentId: null,
    ...overrides,
  }
}

/** Apply a publish action to the given state. */
function publish(
  state: ProcessingProgressState,
  event: BatchProcessingProgress,
): ProcessingProgressState {
  return processingProgressReducer(state, { type: 'publish', progress: event })
}

describe('processingProgressReducer', () => {
  it('starts idle', () => {
    expect(initialProcessingProgressState).toBeNull()
  })

  it('stores the progress published by the service', () => {
    const event = progress({ phase: 'extracting', progress: 0.5, completedCount: 1 })

    expect(publish(initialProcessingProgressState, event)).toEqual(event)
  })

  it('advances through the recognizing, extracting and completed phases', () => {
    const recognizing = publish(
      initialProcessingProgressState,
      progress({
        phase: 'recognizing',
        progress: 0,
        completedCount: 0,
        totalCount: 2,
        succeededCount: 0,
        failedCount: 0,
        currentDocumentId: 'a',
      }),
    )
    expect(recognizing?.phase).toBe('recognizing')
    expect(recognizing?.progress).toBe(0)
    expect(recognizing?.succeededCount).toBe(0)
    expect(recognizing?.failedCount).toBe(0)

    const extracting = publish(
      recognizing,
      progress({
        phase: 'extracting',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        succeededCount: 1,
        failedCount: 0,
        currentDocumentId: 'b',
      }),
    )
    expect(extracting?.phase).toBe('extracting')
    expect(extracting?.progress).toBe(0.5)
    expect(extracting?.succeededCount).toBe(1)
    expect(extracting?.failedCount).toBe(0)

    const completed = publish(
      extracting,
      progress({
        phase: 'completed',
        progress: 1,
        completedCount: 2,
        totalCount: 2,
        succeededCount: 1,
        failedCount: 1,
        currentDocumentId: null,
      }),
    )
    expect(completed?.phase).toBe('completed')
    expect(completed?.progress).toBe(1)
    expect(completed?.succeededCount).toBe(1)
    expect(completed?.failedCount).toBe(1)
  })

  it('clamps an out-of-range fraction instead of trusting the service', () => {
    expect(publish(initialProcessingProgressState, progress({ progress: 5 }))?.progress).toBe(1)
    expect(publish(initialProcessingProgressState, progress({ progress: -1 }))?.progress).toBe(0)
  })

  it('treats a non-finite fraction as zero', () => {
    expect(
      publish(initialProcessingProgressState, progress({ progress: Number.NaN }))?.progress,
    ).toBe(0)
    expect(
      publish(initialProcessingProgressState, progress({ progress: Number.POSITIVE_INFINITY }))
        ?.progress,
    ).toBe(0)
  })

  it('keeps the same object when a progress event changes nothing', () => {
    const first = publish(
      initialProcessingProgressState,
      progress({ progress: 0.5, completedCount: 1 }),
    )
    const second = publish(first, progress({ progress: 0.5, completedCount: 1 }))

    expect(second).toBe(first)
  })

  it('produces a new object when the current document changes', () => {
    const first = publish(initialProcessingProgressState, progress({ currentDocumentId: 'a' }))
    const second = publish(first, progress({ currentDocumentId: 'b' }))

    expect(second).not.toBe(first)
    expect(second?.currentDocumentId).toBe('b')
  })

  it('resets back to the initial state', () => {
    const running = publish(initialProcessingProgressState, progress({ progress: 0.5 }))
    const reset = processingProgressReducer(running, { type: 'reset' })

    expect(reset).toBeNull()
  })

  it('moves a run to the failed phase while keeping the last counts', () => {
    const running = publish(
      initialProcessingProgressState,
      progress({
        phase: 'extracting',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        succeededCount: 1,
        currentDocumentId: 'b',
      }),
    )

    const failed = processingProgressReducer(running, { type: 'fail' })

    expect(failed?.phase).toBe('failed')
    expect(failed?.completedCount).toBe(1)
    expect(failed?.totalCount).toBe(2)
    expect(failed?.succeededCount).toBe(1)
    expect(failed?.currentDocumentId).toBeNull()
  })

  it('produces a failed phase even before any event was published', () => {
    const failed = processingProgressReducer(initialProcessingProgressState, { type: 'fail' })

    expect(failed).toEqual({
      phase: 'failed',
      progress: 0,
      completedCount: 0,
      totalCount: 0,
      succeededCount: 0,
      failedCount: 0,
      currentDocumentId: null,
    })
  })

  it('is referentially stable when the run already failed', () => {
    const failed = processingProgressReducer(initialProcessingProgressState, { type: 'fail' })

    expect(processingProgressReducer(failed, { type: 'fail' })).toBe(failed)
  })

  it('is referentially stable when resetting the initial state', () => {
    expect(processingProgressReducer(initialProcessingProgressState, { type: 'reset' })).toBe(
      initialProcessingProgressState,
    )
  })
})
