/**
 * Main-thread orchestration of a batch of neutral OCR tasks.
 *
 * The orchestrator owns a single long-lived {@link OCRWorkerSession}: the first
 * batch lazily creates the session and loads the engine once, and every
 * subsequent batch reuses the same session, so the engine is never loaded
 * twice. The protocol conversation with the worker (worker creation and
 * subscription, request sending, image transfer, pending responses and fatal
 * worker events) belongs to the session; the orchestrator only sequences the
 * engine switch, the batch and initialization queues and the termination epoch.
 *
 * The orchestrator is deliberately application- and engine-agnostic: it works
 * on the neutral {@link OCRTask} and returns neutral {@link OCRTaskResult}
 * outcomes, receives a `(engineId) => Worker` factory and a request-id
 * generator through its options, never imports an application worker entry
 * point, a medical type or a localized message, and never depends on a
 * concrete engine. The engine id captured when a batch starts is applied to
 * every task of that batch, so a single batch never mixes results from two
 * engines. A batch-wide failure is reported with a technical {@link OCRError};
 * translating it into the interface language is the caller's responsibility.
 */

import type { OCRDocument } from './OCRDocument.ts'
import type { OCRError, OCRErrorCode } from './OCRError.ts'
import { isOCRError } from './OCRError.ts'
import { DEFAULT_OCR_ENGINE_ID, type OCREngineId } from './OCREngineRegistry.ts'
import type { OCRProgressCallback } from './OCRProgress.ts'
import type { OCRTask, OCRTaskResult } from './OCRTask.ts'
import {
  OCROrchestratorError,
  OCRWorkerSession,
  isOCROrchestratorAbortError,
} from './OCRWorkerSession.ts'

/**
 * Logical phases of a batch OCR run.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the available phases can also be inspected at runtime.
 */
export const OCR_BATCH_STATUSES = ['initializing', 'recognizing', 'completed'] as const

/** Phase of a batch OCR run. */
export type OCRBatchStatus = (typeof OCR_BATCH_STATUSES)[number]

/**
 * Progress of a batch OCR run.
 *
 * `progress` is the fraction of the batch that has been finished, in the closed
 * range from `0` to `1`, so the UI can render a single bar without knowing how
 * many tasks were recognized in total. `currentTaskId` points at the task that
 * is being recognized right now, or `null` while the engine is initializing,
 * between tasks and after the batch has finished.
 */
export interface OCRBatchProgress {
  /** Current phase of the batch run. */
  readonly status: OCRBatchStatus

  /** Finished fraction of the batch in the range from 0 to 1. */
  readonly progress: number

  /** Number of tasks that have been processed, successfully or not. */
  readonly completedCount: number

  /** Total number of tasks in the batch. */
  readonly totalCount: number

  /** Identifier of the task being recognized, or `null`. */
  readonly currentTaskId: string | null
}

/** Callback invoked by {@link OCROrchestrator} whenever batch progress changes. */
export type OCRBatchProgressCallback = (progress: OCRBatchProgress) => void

/** Options that tune how {@link OCROrchestrator} is constructed. */
export interface OCROrchestratorOptions {
  /**
   * Factory that creates the OCR Web Worker for a given engine.
   *
   * The factory is only invoked when the worker is actually needed, so a
   * caller passes its own composition root (the real `createOCRWorker` in
   * production, a fake in tests) and the package never imports an application
   * worker entry point.
   */
  readonly createWorker: (engineId: OCREngineId) => Worker

  /**
   * Generator of correlation identifiers for `recognize` requests.
   *
   * Defaults to an internal counter-based generator. The override exists so a
   * caller can supply its own unique-id generator in production and a
   * deterministic one in tests.
   */
  readonly createRequestId?: () => string

  /**
   * Engine used when a batch does not select one explicitly.
   *
   * Defaults to {@link DEFAULT_OCR_ENGINE_ID}, so the previously agreed default
   * engine is unchanged.
   */
  readonly defaultEngineId?: OCREngineId
}

/** Options that tune a single {@link OCROrchestrator.processTasks} call. */
export interface ProcessTasksOptions {
  /** Callback receiving the progress of the whole batch. */
  readonly onProgress?: OCRBatchProgressCallback

  /**
   * Identifier of the OCR engine used for this run.
   *
   * The value is captured when {@link OCROrchestrator.processTasks} is called,
   * so switching the engine afterwards never affects a batch that is already
   * in flight and a single batch never mixes results from two engines. When
   * omitted, {@link OCROrchestratorOptions.defaultEngineId} is used.
   */
  readonly engineId?: OCREngineId

  /**
   * Whether image preprocessing runs before each recognition of the batch.
   *
   * The value is applied to every task of the run and is captured when
   * {@link OCROrchestrator.processTasks} is called, so switching the mode
   * afterwards never affects tasks that are already in flight. When omitted,
   * the engine keeps the preprocessing mode it was configured with and no
   * per-run override is sent to the worker.
   */
  readonly preprocessingEnabled?: boolean
}

/**
 * Ordered outcome of recognizing a single task.
 *
 * The `taskId` keeps a strict link to the input task, so a caller can map the
 * result back onto its own document even when the outcome is consumed out of
 * order. The `result` is the neutral discriminated view of the recognition.
 */
export interface OCRTaskOutcome {
  /** Identifier of the task the outcome belongs to. */
  readonly taskId: string

  /** Recognition result of the task. */
  readonly result: OCRTaskResult
}

/** Turn an unknown thrown value into a human-readable message. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Convert an unknown thrown value into a structured {@link OCRError}.
 *
 * A value that already satisfies the OCR error contract (such as an
 * {@link OCROrchestratorError}) is passed through, so its machine-readable code
 * is preserved; any other value is wrapped with the supplied fallback code.
 *
 * Args:
 *   error: Value thrown while initializing or recognizing.
 *   fallback: Code used when the value is not an {@link OCRError}.
 *
 * Returns:
 *   A structured OCR error describing the failure.
 */
function toOCRError(error: unknown, fallback: OCRErrorCode): OCRError {
  if (isOCRError(error)) {
    return { code: error.code, message: error.message }
  }

  return { code: fallback, message: describeError(error) }
}

/** Build the `aborted` failure raised when the orchestrator is terminated. */
function abortedError(): OCROrchestratorError {
  return new OCROrchestratorError(
    'aborted',
    'The OCR orchestrator was terminated before the operation finished',
  )
}

/** Counter backing the default request-id generator. */
let defaultRequestCounter = 0

/** Generate a correlation identifier when the caller supplies none. */
function defaultCreateRequestId(): string {
  defaultRequestCounter += 1
  return `ocr-request-${defaultRequestCounter}`
}

/**
 * Drive a single OCR Web Worker through the lifecycle of a batch of tasks.
 *
 * The orchestrator owns a single long-lived {@link OCRWorkerSession} and
 * recognizes the tasks strictly one after another, in the order they were
 * provided, which keeps the peak memory usage bounded and matches the
 * sequential batch-processing design. Batches are serialized against each
 * other, so two calls never load two engines at once.
 *
 * Each task is turned into a neutral {@link OCRTaskOutcome}: on success the
 * outcome carries the recognized {@link OCRDocument}; on failure it carries the
 * structured {@link OCRError} and the batch continues with the remaining tasks.
 * A task that already carries an `ocrDocument` is skipped, so re-running a batch
 * never duplicates work and no worker is created when there is nothing left to
 * recognize.
 */
export class OCROrchestrator {
  /** Factory that creates the OCR Web Worker. */
  private readonly createWorker: (engineId: OCREngineId) => Worker

  /** Generator of correlation identifiers for recognition requests. */
  private readonly createRequestId: () => string

  /** Engine used when a batch does not select one explicitly. */
  private readonly defaultEngineId: OCREngineId

  /** Session driving the long-lived worker, or `null` before creation. */
  private session: OCRWorkerSession | null = null

  /** Identifier of the engine the current session was created for. */
  private engineId: OCREngineId

  /** In-flight initialization, shared by concurrent `initialize` calls. */
  private initializing: Promise<void> | null = null

  /** Tail of the queue that keeps overlapping batches in order. */
  private queue: Promise<void> = Promise.resolve()

  /**
   * Tail of the queue that keeps overlapping engine initializations in order.
   *
   * Initializations are serialized so that the engine id recorded on the
   * orchestrator and the session that was actually created can never disagree,
   * even when two different engines are requested concurrently.
   */
  private initializationQueue: Promise<void> = Promise.resolve()

  /**
   * Bumped by every {@link OCROrchestrator.terminate} call.
   *
   * A queued initialization captures the value at request time and is dropped
   * when it no longer matches, so a termination never leaves a stale request
   * creating a fresh session after the orchestrator has been released.
   */
  private initializationEpoch = 0

  /**
   * Create an orchestrator.
   *
   * No worker is created until the first {@link OCROrchestrator.initialize} or
   * {@link OCROrchestrator.processTasks} call, so constructing an orchestrator
   * is cheap and side-effect free.
   *
   * Args:
   *   options: Worker factory and optional request-id generator and default
   *     engine overrides.
   */
  constructor(options: OCROrchestratorOptions) {
    this.createWorker = options.createWorker
    this.createRequestId = options.createRequestId ?? defaultCreateRequestId
    this.defaultEngineId = options.defaultEngineId ?? DEFAULT_OCR_ENGINE_ID
    this.engineId = this.defaultEngineId
  }

  /**
   * Load the OCR engine and its language data.
   *
   * The engine currently selected on the orchestrator is loaded. The session is
   * created on the first call and reused afterwards. Calling `initialize` on an
   * already initialized orchestrator is a no-op, and overlapping calls share a
   * single in-flight initialization, so the engine is loaded at most once per
   * session. When calls overlap, only the progress callback of the first one is
   * used.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   *
   * Raises:
   *   OCROrchestratorError: When the engine cannot be loaded. The code is
   *     `initialization_failed`; or when the orchestrator is terminated while
   *     initialization is in flight. The code is `aborted`.
   */
  async initialize(onProgress?: OCRProgressCallback): Promise<void> {
    return this.initializeEngine(this.engineId, onProgress)
  }

  /**
   * Load a specific OCR engine and its language data.
   *
   * When the requested engine differs from the one the orchestrator currently
   * holds, the current session is released first and a fresh one is created for
   * the new engine, so two engines are never alive at once and a batch cannot
   * mix their results. Re-requesting the already initialized engine is a no-op.
   * Concurrent requests are serialized, so the engine id recorded on the
   * orchestrator always matches the session that was actually created even when
   * several different engines are requested in the same tick.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   *
   * Raises:
   *   OCROrchestratorError: When the engine cannot be loaded. The code is
   *     `initialization_failed`; or when the orchestrator is terminated while
   *     initialization is in flight. The code is `aborted`.
   */
  initializeEngine(engineId: OCREngineId, onProgress?: OCRProgressCallback): Promise<void> {
    const epoch = this.initializationEpoch
    const run = this.initializationQueue.then(() => {
      if (this.initializationEpoch !== epoch) {
        // A termination happened while the request was queued, so the engine
        // must not be loaded again.
        throw abortedError()
      }

      return this.runInitializeEngine(engineId, onProgress)
    })
    this.initializationQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Load a single engine, assuming the initialization queue is free. */
  private async runInitializeEngine(
    engineId: OCREngineId,
    onProgress?: OCRProgressCallback,
  ): Promise<void> {
    if (this.session && this.engineId === engineId && this.session.isInitialized) {
      return
    }

    if (!this.session || this.engineId !== engineId) {
      // Switching engines releases the current session first, so the new engine
      // is loaded from a clean state and the old worker is never reused.
      await this.releaseSession()
      this.engineId = engineId
      this.session = new OCRWorkerSession(engineId, {
        createWorker: this.createWorker,
        createRequestId: this.createRequestId,
      })
    }

    const session = this.session
    if (!this.initializing) {
      this.initializing = session.initialize(onProgress)
    }

    const pending = this.initializing
    try {
      await pending
    } finally {
      if (this.initializing === pending) {
        this.initializing = null
      }
    }
  }

  /**
   * Recognize a batch of tasks sequentially with a single worker.
   *
   * The batch is recognized in the order the tasks were provided and batches
   * are serialized against each other, so two calls never load two engines at
   * once. The engine is initialized on demand, and a task whose `ocrDocument`
   * is already set is skipped rather than recognized again. A failure of an
   * individual task produces a `failed` outcome and does not interrupt the rest
   * of the batch; the outcome carries the technical {@link OCRError} so the
   * caller can explain the reason in its own language.
   *
   * Args:
   *   tasks: Tasks to recognize, in selection order.
   *   options: Optional progress callback, per-run preprocessing mode and
   *     engine selection for the whole batch.
   *
   * Returns:
   *   A promise resolving to the outcomes in the same order as the input tasks,
   *   each carrying its `taskId` and the neutral recognition result. An empty
   *   input yields an empty array without creating a worker.
   *
   * Raises:
   *   OCROrchestratorError: When the engine cannot be initialized. The code is
   *     `initialization_failed` and the message is the technical reason, because
   *     a failed engine affects the whole batch; or when the orchestrator is
   *     terminated while the batch is running. The code is `aborted`.
   */
  processTasks(
    tasks: readonly OCRTask[],
    options: ProcessTasksOptions = {},
  ): Promise<readonly OCRTaskOutcome[]> {
    const run = this.queue.then(() => this.runBatch(tasks, options))
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Release the OCR engine and stop the worker.
   *
   * The worker is notified through the typed protocol so that it can release
   * the engine and close itself, so no engine instance is left alive after a
   * batch. The orchestrator can be used again afterwards: the next
   * {@link OCROrchestrator.processTasks} call creates a fresh session. Calling
   * `terminate` on an orchestrator without a session is a no-op.
   *
   * `terminate` is intended to be called once a batch has finished; it does not
   * wait for an in-flight batch: any initialization or recognition that is
   * still pending is rejected with the `aborted` code, so callers never wait
   * forever and the batch queue cannot wedge.
   *
   * Returns:
   *   A promise that resolves once the shutdown request has been handed to the
   *   worker. The protocol has no shutdown acknowledgement, so the worker is
   *   expected to release the engine and close itself; the worker thread is not
   *   stopped synchronously, so the typed `terminate` message is never lost.
   */
  terminate(): Promise<void> {
    this.initializationEpoch += 1
    return this.releaseSession()
  }

  /**
   * Release the current session and reject everything that is still in flight.
   *
   * Shared by {@link OCROrchestrator.terminate} and the engine switch inside
   * {@link OCROrchestrator.initializeEngine}; unlike `terminate` it does not
   * invalidate queued initialization requests, because a switch is expected to
   * be followed by loading the newly selected engine.
   */
  private releaseSession(): Promise<void> {
    const session = this.session
    this.session = null
    this.initializing = null

    if (!session) {
      return Promise.resolve()
    }

    return session.terminate()
  }

  /** Run a single batch, preserving order and surviving per-task errors. */
  private async runBatch(
    tasks: readonly OCRTask[],
    options: ProcessTasksOptions,
  ): Promise<readonly OCRTaskOutcome[]> {
    const totalCount = tasks.length
    const onProgress = options.onProgress
    const preprocessingEnabled = options.preprocessingEnabled
    const engineId = options.engineId ?? this.defaultEngineId

    if (totalCount === 0) {
      onProgress?.({
        status: 'completed',
        progress: 1,
        completedCount: 0,
        totalCount: 0,
        currentTaskId: null,
      })
      return []
    }

    if (!tasks.some((task) => !task.ocrDocument)) {
      // Every task already carries its recognition result, so there is nothing
      // to recognize and no reason to create the session or load the engine.
      onProgress?.({
        status: 'completed',
        progress: 1,
        completedCount: totalCount,
        totalCount,
        currentTaskId: null,
      })
      return tasks.map((task) => ({
        taskId: task.id,
        result: { status: 'recognized', document: task.ocrDocument as OCRDocument },
      }))
    }

    if (!this.session?.isInitialized || this.engineId !== engineId) {
      onProgress?.({
        status: 'initializing',
        progress: 0,
        completedCount: 0,
        totalCount,
        currentTaskId: null,
      })
      try {
        await this.initializeEngine(engineId)
      } catch (error) {
        if (isOCROrchestratorAbortError(error)) {
          throw error
        }

        // A failed engine is a critical, batch-wide problem: no task can be
        // recognized, so the batch stops with a single technical reason instead
        // of marking every task as failed one by one.
        throw new OCROrchestratorError(
          'initialization_failed',
          toOCRError(error, 'initialization_failed').message,
        )
      }
    }

    const outcomes: OCRTaskOutcome[] = []
    let completedCount = 0

    for (const task of tasks) {
      if (task.ocrDocument) {
        outcomes.push({
          taskId: task.id,
          result: { status: 'recognized', document: task.ocrDocument },
        })
        completedCount += 1
        onProgress?.({
          status: 'recognizing',
          progress: completedCount / totalCount,
          completedCount,
          totalCount,
          currentTaskId: null,
        })
        continue
      }

      onProgress?.({
        status: 'recognizing',
        progress: completedCount / totalCount,
        completedCount,
        totalCount,
        currentTaskId: task.id,
      })

      try {
        const document = await this.recognize(task, preprocessingEnabled)
        outcomes.push({ taskId: task.id, result: { status: 'recognized', document } })
      } catch (error) {
        if (isOCROrchestratorAbortError(error)) {
          throw error
        }

        // A worker can be released in the middle of a batch when it crashes.
        // The engine is then gone, and the next `recognize` would run on a
        // fresh worker that was never initialized. Treat that as a batch-wide
        // engine failure and stop, so the caller retries the whole batch
        // instead of failing every remaining task on an uninitialized worker.
        if (!this.session?.isInitialized) {
          throw new OCROrchestratorError(
            'initialization_failed',
            toOCRError(error, 'initialization_failed').message,
          )
        }

        outcomes.push({
          taskId: task.id,
          result: { status: 'failed', error: toOCRError(error, 'unknown_error') },
        })
      }

      completedCount += 1
      onProgress?.({
        status: 'recognizing',
        progress: completedCount / totalCount,
        completedCount,
        totalCount,
        currentTaskId: null,
      })
    }

    onProgress?.({
      status: 'completed',
      progress: 1,
      completedCount,
      totalCount,
      currentTaskId: null,
    })
    return outcomes
  }

  /**
   * Recognize a single task through the shared session.
   *
   * The optional preprocessing mode is forwarded to the session for this task
   * only. When it is `undefined` the request omits the field, so the engine
   * keeps its configured mode and the worker is never re-initialized to switch
   * modes.
   *
   * Args:
   *   task: Task to recognize.
   *   preprocessingEnabled: Optional per-run preprocessing override.
   */
  private recognize(task: OCRTask, preprocessingEnabled?: boolean): Promise<OCRDocument> {
    const session = this.session
    if (!session) {
      return Promise.reject(abortedError())
    }

    return session.recognize(task.image, preprocessingEnabled)
  }
}
