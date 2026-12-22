/**
 * Medical Parser adapter over the neutral OCR orchestration.
 *
 * The reusable main-thread batch orchestration lives in `@confidentscan/ocr-core`: it
 * owns the worker session, the batch and initialization queues, the engine
 * switch, the termination epoch and the neutral progress. This module is the
 * thin application adapter on top of it. The neutral orchestrator (already
 * wired to the Medical Parser worker factory by the main-thread composition
 * root) is injected, so this adapter only adapts the neutral {@link OCRTask}
 * onto the application {@link Document} and maps the neutral outcomes back onto
 * the document model: the status, the recognized `ocrDocument` and the
 * user-facing `ocrError`.
 *
 * The neutral core never localizes its failures and never knows about the
 * application document, so the technical {@link OCRError} it returns is turned
 * into an interface message here, exactly once, through {@link describeOCRError}.
 * A previously recognized document is returned untouched, and a stale failure
 * reason is dropped when a retry succeeds.
 */

import type { OCRTask, OCRTaskResult } from '@confidentscan/ocr-core'
import {
  OCROrchestrator as NeutralOCROrchestrator,
  OCROrchestratorError,
  isOCROrchestratorAbortError,
  type OCREngineId,
  type OCRProgressCallback,
} from '@confidentscan/ocr-core'

import type {
  BatchOCROrchestrator,
  ProcessDocumentsOptions,
} from '@/application/ports/OCROrchestrator.ts'
import { describeOCRError, type OCRDocument } from '@/domain/ocr/index.ts'
import type { OCRError } from '@confidentscan/ocr-core'

export { OCROrchestratorError } from '@confidentscan/ocr-core'

/** Options that tune how {@link OCROrchestrator} is constructed. */
export interface OCROrchestratorOptions {
  /**
   * Neutral orchestrator that owns the worker session and the batch queues.
   *
   * The main-thread composition root builds it (binding the concrete
   * `createOCRWorker` factory to `ocr.worker.ts`) and passes it in, so the
   * application adapter never imports the infrastructure worker factory and the
   * concrete factory is chosen in exactly one place. A test can pass a neutral
   * orchestrator configured with a fake worker.
   */
  readonly orchestrator: NeutralOCROrchestrator
}

/** Subject type with its properties made writable, for in-place key removal. */
type Mutable<TSubject> = { -readonly [K in keyof TSubject]: TSubject[K] }

/**
 * Move a recognized subject to the `completed` status, dropping a stale reason.
 *
 * A subject that failed earlier and is retried successfully must not keep its
 * previous `ocrError`, so the key is removed as an own property instead of
 * being set to `undefined` (a present key would still be observed by callers
 * that test for its existence). The subject keeps every other field and gains
 * the recognized document and the `completed` status, so the caller's concrete
 * subject type is preserved.
 *
 * Args:
 *   subject: Subject whose recognition succeeded.
 *   ocrDocument: Recognized document to attach.
 *
 * Returns:
 *   A copy of the subject in the `completed` status without a stale reason.
 */
function completeOCRSubject<TSubject extends OCRTask>(
  subject: TSubject,
  ocrDocument: OCRDocument,
): TSubject {
  const completed: Mutable<TSubject> & { status: string } = {
    ...subject,
    status: 'completed',
    ocrDocument,
  }
  delete completed.ocrError

  return completed
}

/**
 * Mark a document as failed, attaching a human-readable reason.
 *
 * The document keeps every other field and only gains the `failed` status and
 * an `ocrError` whose message is understandable to the user. The technical
 * neutral error is translated once, here, through {@link describeOCRError}.
 * Returning a new immutable document keeps the caller's input untouched.
 *
 * Args:
 *   subject: Subject whose recognition failed.
 *   error: Structured neutral failure reported by the core.
 *
 * Returns:
 *   A copy of the subject in the `failed` status with the reason attached.
 */
function markSubjectFailed<TSubject extends OCRTask>(subject: TSubject, error: OCRError): TSubject {
  const failed: TSubject & { status: 'failed'; ocrError: OCRError } = {
    ...subject,
    status: 'failed',
    ocrError: { code: error.code, message: describeOCRError(error) },
  }

  return failed
}

/**
 * Map a neutral outcome back onto the caller's document model.
 *
 * A document that already carries an `ocrDocument` was skipped by the core and
 * is returned untouched, so re-running a batch never rewrites the status or the
 * recognized data. A recognized outcome moves the document to `completed` with
 * the recognized document and no stale reason; a failed outcome marks it
 * `failed` with the localized reason.
 *
 * Args:
 *   subject: Input document the outcome belongs to.
 *   result: Neutral recognition result reported by the core.
 *
 * Returns:
 *   The adapted document.
 */
function applyOCRResult<TSubject extends OCRTask>(
  subject: TSubject,
  result: OCRTaskResult,
): TSubject {
  if (subject.ocrDocument) {
    return subject
  }

  if (result.status === 'recognized') {
    return completeOCRSubject(subject, result.document)
  }

  return markSubjectFailed(subject, result.error)
}

/**
 * Translate a batch-wide neutral failure into the interface language.
 *
 * An abort is propagated unchanged so the caller can recognize the
 * cancellation. Any other structured failure is re-created with the same code
 * and the user-facing message, so a failed engine keeps its previous
 * user-facing explanation.
 *
 * Args:
 *   error: Value thrown by the neutral orchestration.
 *
 * Returns:
 *   The value to re-throw.
 */
function translateBatchError(error: unknown): unknown {
  if (isOCROrchestratorAbortError(error)) {
    return error
  }

  if (error instanceof OCROrchestratorError) {
    return new OCROrchestratorError(
      error.code,
      describeOCRError({ code: error.code, message: error.message }),
    )
  }

  return error
}

/**
 * Drive the neutral OCR orchestration on behalf of the Medical Parser.
 *
 * The reusable batch and worker lifecycle live in `@confidentscan/ocr-core`; this
 * adapter receives the neutral orchestrator (wired to the Medical Parser worker
 * factory by the composition root), adapts the application {@link OCRTask}
 * documents onto it and maps the neutral outcomes back onto the document model.
 * The public surface is unchanged, so the existing consumers keep working
 * without knowing where the orchestration lives.
 */
export class OCROrchestrator implements BatchOCROrchestrator {
  /** Neutral orchestrator that owns the worker session and the queues. */
  private readonly core: NeutralOCROrchestrator

  /**
   * Create an orchestrator.
   *
   * No worker is created until the first {@link OCROrchestrator.initialize} or
   * {@link OCROrchestrator.processDocuments} call, so constructing an
   * orchestrator is cheap and side-effect free.
   *
   * Args:
   *   options: Neutral orchestrator to adapt.
   */
  constructor(options: OCROrchestratorOptions) {
    this.core = options.orchestrator
  }

  /**
   * Load the OCR engine and its language data.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  async initialize(onProgress?: OCRProgressCallback): Promise<void> {
    return this.core.initialize(onProgress)
  }

  /**
   * Load a specific OCR engine and its language data.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  initializeEngine(engineId: OCREngineId, onProgress?: OCRProgressCallback): Promise<void> {
    return this.core.initializeEngine(engineId, onProgress)
  }

  /**
   * Recognize a batch of documents sequentially with a single worker.
   *
   * The documents are adapted onto the neutral {@link OCRTask} and recognized
   * by the neutral orchestration, which preserves the input order and survives
   * a per-document failure. Each neutral outcome is mapped back onto the
   * caller's document model.
   *
   * Args:
   *   documents: Documents to recognize, in selection order.
   *   options: Optional progress callback, per-run preprocessing mode and
   *     engine selection for the whole batch.
   *
   * Returns:
   *   A promise resolving to the updated documents in the same order, with
   *   `ocrDocument` and `status` filled in for the processed documents, and
   *   `ocrError` filled in for the ones that failed. An empty input yields an
   *   empty array without creating a worker.
   *
   * Raises:
   *   OCROrchestratorError: When the engine cannot be initialized. The code is
   *     `initialization_failed` and the message is a general, human-readable
   *     explanation, because a failed engine affects the whole batch; or when
   *     the orchestrator is terminated while the batch is running. The code is
   *     `aborted`.
   */
  async processDocuments<TSubject extends OCRTask>(
    documents: readonly TSubject[],
    options: ProcessDocumentsOptions = {},
  ): Promise<readonly TSubject[]> {
    const onProgress = options.onProgress

    let outcomes
    try {
      outcomes = await this.core.processTasks(documents, {
        engineId: options.engineId,
        preprocessingEnabled: options.preprocessingEnabled,
        onProgress: onProgress
          ? (progress) =>
              onProgress({
                status: progress.status,
                progress: progress.progress,
                completedCount: progress.completedCount,
                totalCount: progress.totalCount,
                currentDocumentId: progress.currentTaskId,
              })
          : undefined,
      })
    } catch (error) {
      throw translateBatchError(error)
    }

    return documents.map((document, index) => {
      const outcome = outcomes[index]
      if (!outcome) {
        return document
      }
      return applyOCRResult(document, outcome.result)
    })
  }

  /**
   * Release the OCR engine and stop the worker.
   *
   * Returns:
   *   A promise that resolves once the shutdown request has been handed over.
   */
  terminate(): Promise<void> {
    return this.core.terminate()
  }
}
