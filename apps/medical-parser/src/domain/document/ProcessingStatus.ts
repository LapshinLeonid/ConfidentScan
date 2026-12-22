/**
 * Lifecycle status of a {@link Document} in the processing pipeline.
 *
 * The union is intentionally wider than the current stage needs. Stage 1 only
 * produces documents in the `uploaded` status; the remaining values are
 * declared up front so that later stages can reuse the same contract without
 * changing existing code.
 *
 * This module deliberately contains no transition logic between statuses.
 */
export type ProcessingStatus =
  'uploaded' | 'preprocessing' | 'recognizing' | 'extracting' | 'completed' | 'failed'
