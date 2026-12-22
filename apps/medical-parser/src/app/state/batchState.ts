import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

/**
 * Fallback text shown when a whole-batch failure carries no usable reason.
 *
 * The service is expected to report a human-readable message with a `failed`
 * job, but an unexpected rejection or an empty reason would otherwise leave the
 * user without any explanation. This message keeps the error banner readable
 * in those cases.
 */
export const DEFAULT_PROCESSING_ERROR_MESSAGE =
  'Не удалось обработать пачку. Попробуйте запустить распознавание ещё раз.'

/**
 * In-memory state of the image batch being assembled on the processing page.
 *
 * The state deliberately lives only in memory: it holds the accepted
 * {@link Document}s and the files that were rejected while accepting them. It
 * is never written to `localStorage`, `IndexedDB`, a backend or any other
 * persistent storage, and it is discarded when the owning component unmounts.
 */
export interface BatchState {
  /** Documents accepted into the current batch, in selection order. */
  readonly documents: readonly Document[]

  /** Files rejected while accepting the current batch, with their reasons. */
  readonly rejected: readonly RejectedFile[]

  /**
   * Whether processing of the batch has started.
   *
   * While `true` the batch is frozen: documents and rejected files can no
   * longer be added or removed. The flag is set when a run starts and cleared
   * again once the run settles — on success, on a whole-batch failure and on
   * cancellation — so the batch is only frozen while a processing run is
   * actually in flight. Once cleared, the batch is editable again and a new run
   * can be started.
   */
  readonly isProcessingStarted: boolean

  /**
   * Result of the last processing run, or `null` before any run.
   *
   * While the batch is being processed the job keeps the documents in their
   * selection order and one aggregated result per document. The job is cleared
   * as soon as the batch is modified, so it always describes the current
   * documents.
   */
  readonly job: ProcessingJob | null

  /**
   * Message of a whole-batch failure, or `null` when there is nothing to show.
   *
   * It is set when a run fails as a whole — either because the returned job is
   * `failed` or because the service rejected unexpectedly — and is cleared
   * again as soon as the batch is modified or a new run starts. A failure of an
   * individual document does not set it, so the interface can tell a batch-wide
   * failure apart from a partial one and only the former is shown as an error
   * banner.
   */
  readonly processingError: string | null

  /**
   * Whether the batch should rely on the built-in Tesseract layout.
   *
   * When `true` the recognition keeps the segmentation and layout produced by
   * Tesseract itself; when `false` the text layout is reconstructed from the
   * recognized blocks instead. It defaults to `true`, so the native
   * segmentation is preferred unless the user explicitly asks for the
   * geometric reconstruction. The flag is a user choice and is therefore kept
   * across batch edits and runs.
   */
  readonly layoutMode: boolean
}

/** The empty batch used before any file has been accepted. */
export const initialBatchState: BatchState = {
  documents: [],
  rejected: [],
  isProcessingStarted: false,
  job: null,
  processingError: null,
  layoutMode: true,
}

/**
 * Actions that mutate the {@link BatchState}.
 *
 * The batch owns both the accepted documents and the rejected files, so
 * adding a batch appends to both lists at once and clearing it resets both.
 * This keeps the summary and the rejection list from drifting apart.
 */
export type BatchAction =
  | {
      readonly type: 'addFiles'
      readonly documents: readonly Document[]
      readonly rejected: readonly RejectedFile[]
    }
  | { readonly type: 'removeDocument'; readonly documentId: string }
  | { readonly type: 'removeRejected'; readonly rejectedFile: RejectedFile }
  | { readonly type: 'clearBatch' }
  | { readonly type: 'setProcessingStarted'; readonly isProcessingStarted: boolean }
  | { readonly type: 'setJob'; readonly job: ProcessingJob | null }
  | { readonly type: 'setProcessingError'; readonly message: string | null }
  | { readonly type: 'setLayoutMode'; readonly enabled: boolean }

/**
 * Reduce the batch state for a single action.
 *
 * Adding appends to the existing batch instead of replacing it, so selecting
 * files twice accumulates both selections. Every mutating action is ignored
 * once {@link BatchState.isProcessingStarted} is `true`, which freezes the
 * batch while a processing run is in flight. Unknown identifiers are ignored
 * and return the previous state unchanged, so the reducer stays referentially
 * stable when an action has no effect.
 *
 * Modifying the batch drops both the settled job and the whole-batch error, so
 * neither can describe documents that are no longer part of the batch. A
 * `setJob` action keeps them in sync: a `failed` job carries its reason into
 * {@link BatchState.processingError}, while a `completed` job clears it. A
 * `failed` job only processed a prefix of the batch, so its documents are
 * merged back into the current batch instead of replacing it, keeping the
 * unprocessed documents available for a retry.
 *
 * Args:
 *   state: Current batch state.
 *   action: Action to apply.
 *
 * Returns:
 *   The next batch state. The previous state is returned unchanged when the
 *   action has no effect or the batch is frozen.
 */
export function batchReducer(state: BatchState, action: BatchAction): BatchState {
  switch (action.type) {
    case 'addFiles': {
      if (state.isProcessingStarted) {
        return state
      }

      if (action.documents.length === 0 && action.rejected.length === 0) {
        return state
      }

      return {
        documents: [...state.documents, ...action.documents],
        rejected: [...state.rejected, ...action.rejected],
        isProcessingStarted: state.isProcessingStarted,
        job: null,
        processingError: null,
        layoutMode: state.layoutMode,
      }
    }

    case 'removeDocument': {
      if (state.isProcessingStarted) {
        return state
      }

      const documents = state.documents.filter((document) => document.id !== action.documentId)
      if (documents.length === state.documents.length) {
        return state
      }

      return { ...state, documents, job: null, processingError: null }
    }

    case 'removeRejected': {
      if (state.isProcessingStarted) {
        return state
      }

      const targetKey = rejectedFileKey(action.rejectedFile)
      const index = state.rejected.findIndex((file) => rejectedFileKey(file) === targetKey)
      if (index === -1) {
        return state
      }

      const rejected = state.rejected.filter((_file, fileIndex) => fileIndex !== index)
      return { ...state, rejected, job: null, processingError: null }
    }

    case 'clearBatch': {
      if (state.isProcessingStarted) {
        return state
      }

      if (
        state.documents.length === 0 &&
        state.rejected.length === 0 &&
        state.job === null &&
        state.processingError === null
      ) {
        return state
      }

      return { ...state, documents: [], rejected: [], job: null, processingError: null }
    }

    case 'setProcessingStarted': {
      if (state.isProcessingStarted === action.isProcessingStarted) {
        return state
      }

      return { ...state, isProcessingStarted: action.isProcessingStarted }
    }

    case 'setJob': {
      if (action.job === null) {
        return state.job === null && state.processingError === null
          ? state
          : { ...state, job: null, processingError: null }
      }

      // The processed documents carry the recognition result and the sections,
      // so the state adopts them while keeping the job's order. A completed job
      // processed the whole batch, so it can replace the documents outright. A
      // failed job only processed a prefix, so its results are merged back into
      // the current batch: the unprocessed documents stay in place and a retry
      // still runs the whole batch. An empty job (an empty batch) leaves the
      // current documents untouched.
      const documents =
        action.job.status === 'failed'
          ? mergeProcessedDocuments(state.documents, action.job.documents)
          : action.job.documents.length > 0
            ? action.job.documents
            : state.documents
      // A whole-batch failure carries the reason to display; a completed job
      // (even one with failed documents) leaves the error banner empty.
      const processingError =
        action.job.status === 'failed' ? normalizeProcessingError(action.job.errorMessage) : null
      if (
        state.job === action.job &&
        documents === state.documents &&
        state.processingError === processingError
      ) {
        return state
      }

      return { ...state, job: action.job, documents, processingError }
    }

    case 'setProcessingError': {
      if (state.processingError === action.message) {
        return state
      }

      return { ...state, processingError: action.message }
    }

    case 'setLayoutMode': {
      if (state.layoutMode === action.enabled) {
        return state
      }

      return { ...state, layoutMode: action.enabled }
    }
  }
}

/**
 * Merge the results of a partially processed batch back into the current one.
 *
 * A whole-batch failure can interrupt a run after only a prefix of the batch
 * has been processed, so the job carries just those documents. Mapping them
 * back onto the current batch by identifier keeps every unprocessed document
 * in place, so a retry still covers the whole batch, while the documents that
 * were already recognized keep their result.
 *
 * Args:
 *   current: Documents currently held by the batch, in selection order.
 *   processed: Documents processed before the failure, in processing order.
 *
 * Returns:
 *   The current documents with the processed ones substituted, or the current
 *   list unchanged when there is nothing to merge or no document matched.
 */
function mergeProcessedDocuments(
  current: readonly Document[],
  processed: readonly Document[],
): readonly Document[] {
  if (processed.length === 0) {
    return current
  }

  const byId = new Map(processed.map((document) => [document.id, document]))
  let changed = false
  const merged = current.map((document) => {
    const replacement = byId.get(document.id)
    if (replacement !== undefined && replacement !== document) {
      changed = true
      return replacement
    }

    return document
  })

  return changed ? merged : current
}

/**
 * Normalize the reason of a whole-batch failure.
 *
 * Args:
 *   message: Reason reported by the service, possibly missing or blank.
 *
 * Returns:
 *   The trimmed reason, or {@link DEFAULT_PROCESSING_ERROR_MESSAGE} when the
 *   service did not provide a usable one.
 */
export function normalizeProcessingError(message: string | undefined): string {
  const trimmed = message?.trim()
  return trimmed ? trimmed : DEFAULT_PROCESSING_ERROR_MESSAGE
}

/**
 * Build a stable key for a rejected file.
 *
 * The key is derived from the fields that describe the rejection rather than
 * from the object identity, so a rejection can be removed even when the caller
 * passes an equivalent object instead of the exact instance that was stored.
 * The separator cannot appear in a file name, so distinct fields cannot
 * accidentally collide.
 *
 * Args:
 *   file: Rejected-file entry to key.
 *
 * Returns:
 *   A string that uniquely describes the rejection's fields.
 */
function rejectedFileKey(file: RejectedFile): string {
  return `${file.fileName}\u0000${file.errorCode}\u0000${file.reason}`
}
