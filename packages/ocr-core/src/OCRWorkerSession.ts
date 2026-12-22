/**
 * Main-thread client of a single OCR Web Worker session.
 *
 * The session owns one long-lived worker and the protocol conversation with
 * it: it lazily creates and subscribes the worker, sends `init`, `recognize`
 * and `terminate` requests, transfers the original image bytes with the
 * existing {@link getOCRWorkerRequestTransferables} helper, keeps the pending
 * initialization and recognitions and routes every response back to the
 * waiting promise. It also reacts to a fatal `error` or `messageerror` from
 * the worker so that no wait hangs forever.
 *
 * The session is deliberately application- and engine-agnostic: it receives a
 * `(engineId) => Worker` factory and a request-id generator through its
 * options, never imports the application worker entry point, the shared
 * unique-id generator or any medical type, and does not localize its failures.
 * The factory is only invoked when the worker is actually needed, so
 * constructing a session has no side effects.
 *
 * Engine switching, the batch and initialization queues and the termination
 * epoch stay in the application orchestrator: a session represents a single
 * worker and its readiness, so a caller that wants to change the engine
 * releases the current session and creates a new one.
 */

import type { OCRDocument } from './OCRDocument.ts'
import type { OCRError, OCRErrorCode } from './OCRError.ts'
import type { OCRImageSource } from './OCRImage.ts'
import type { OCRProgressCallback } from './OCRProgress.ts'
import type { OCREngineId } from './OCREngineRegistry.ts'
import type {
  OCRWorkerBufferImage,
  OCRWorkerRecognizeRequest,
  OCRWorkerRequest,
  OCRWorkerResponse,
} from './OCRWorkerProtocol.ts'
import { getOCRWorkerRequestTransferables, isOCRWorkerResponse } from './OCRWorkerProtocol.ts'

/**
 * Error raised by the OCR worker session when a request cannot be completed.
 *
 * The instance satisfies the engine-agnostic {@link OCRError} contract so that
 * callers can inspect the machine-readable {@link OCRErrorCode}. The `aborted`
 * code is reserved for a request that was still in flight when the session was
 * terminated or released, so a single {@link isOCROrchestratorAbortError} check
 * recognizes every cancellation regardless of the layer that produced it.
 */
export class OCROrchestratorError extends Error implements OCRError {
  /** Stable reason for the failure. */
  readonly code: OCRErrorCode

  constructor(code: OCRErrorCode, message: string) {
    super(message)
    this.name = 'OCROrchestratorError'
    this.code = code
  }
}

/**
 * Check whether a thrown value reports that the session was terminated.
 *
 * Args:
 *   error: Value thrown while initializing or recognizing.
 *
 * Returns:
 *   `true` when the value is an {@link OCROrchestratorError} carrying the
 *   `aborted` code, so the caller can stop instead of treating it as a real
 *   failure.
 */
export function isOCROrchestratorAbortError(error: unknown): boolean {
  return error instanceof OCROrchestratorError && error.code === 'aborted'
}

/** Options that tune how {@link OCRWorkerSession} is constructed. */
export interface OCRWorkerSessionOptions {
  /**
   * Factory that creates the OCR Web Worker for the session engine.
   *
   * The factory is only invoked when the session first needs the worker, so a
   * caller can pass the real `createOCRWorker` in production and a fake in
   * tests without loading an engine.
   */
  readonly createWorker: (engineId: OCREngineId) => Worker

  /**
   * Generator of correlation identifiers for `recognize` requests.
   *
   * The session never generates an identifier itself, so a caller can supply
   * the shared unique-id generator in production and a deterministic one in
   * tests.
   */
  readonly createRequestId: () => string
}

/** In-flight initialization of the OCR engine. */
interface PendingInitialization {
  /** Callback receiving the raw engine initialization progress. */
  readonly onProgress?: OCRProgressCallback

  /** Resolve the waiting {@link OCRWorkerSession.initialize} call. */
  readonly resolve: () => void

  /** Reject the waiting {@link OCRWorkerSession.initialize} call. */
  readonly reject: (error: OCROrchestratorError) => void

  /** Promise handed back to every caller of {@link OCRWorkerSession.initialize}. */
  readonly promise: Promise<void>
}

/** In-flight recognition of a single image. */
interface PendingRecognition {
  /** Resolve the waiting recognition with the recognized document. */
  readonly resolve: (document: OCRDocument) => void

  /** Reject the waiting recognition. */
  readonly reject: (error: OCROrchestratorError) => void
}

/** Turn an unknown thrown value into a human-readable message. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build a human-readable reason from a fatal OCR Web Worker event.
 *
 * A worker can fail before the protocol ever delivers a `ready` or `error`
 * message: it can crash while loading its bundle or one of its dependencies
 * (for example the ONNX Runtime WASM runtime), and the browser then reports the
 * failure through an `error` event instead of the message channel. The event is
 * read structurally so the same helper works for an `ErrorEvent` and for a
 * `messageerror` whose payload cannot be deserialized.
 *
 * Args:
 *   event: Event emitted by the worker.
 *
 * Returns:
 *   A human-readable reason, never empty.
 */
function describeWorkerFailure(event: Event): string {
  const message = (event as { message?: unknown }).message
  if (typeof message === 'string' && message.length > 0) {
    return message
  }

  const error = (event as { error?: unknown }).error
  if (error !== undefined && error !== null) {
    return describeError(error)
  }

  return 'the worker crashed or sent an unreadable message'
}

/** Build the `aborted` failure raised when the session is released. */
function abortedError(): OCROrchestratorError {
  return new OCROrchestratorError(
    'aborted',
    'The OCR worker session was terminated before the operation finished',
  )
}

/**
 * Convert a domain image into the transfer payload of the worker protocol.
 *
 * The original encoded bytes are read once and handed over as an
 * {@link OCRWorkerBufferImage}, so the worker can rebuild an `ImageSource`
 * without re-encoding the image and the block coordinates stay in the
 * coordinate system of the original image.
 *
 * Args:
 *   image: Original image backing a document.
 *
 * Returns:
 *   A buffer image payload ready to be transferred to the worker.
 */
async function buildBufferImage(image: OCRImageSource): Promise<OCRWorkerBufferImage> {
  return {
    kind: 'buffer',
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    buffer: await image.blob.arrayBuffer(),
  }
}

/**
 * Drive a single OCR Web Worker through its lifecycle.
 *
 * The session creates the worker on first use, loads the engine once and then
 * serves recognitions strictly one after another, so the peak memory usage
 * stays bounded. A fatal worker event rejects every pending request with a
 * typed error instead of hanging and detaches the dead worker, so the session
 * can be used again and starts from a clean state.
 */
export class OCRWorkerSession {
  /** Identifier of the engine the session loads. */
  private readonly engineId: OCREngineId

  /** Factory that creates the worker for {@link OCRWorkerSession.engineId}. */
  private readonly createWorker: (engineId: OCREngineId) => Worker

  /** Generator of correlation identifiers for `recognize` requests. */
  private readonly createRequestId: () => string

  /** The long-lived worker, or `null` before creation and after release. */
  private worker: Worker | null = null

  /** Whether the current worker has finished initializing the engine. */
  private initialized = false

  /** Initialization that is waiting for the worker to become ready. */
  private pendingInitialization: PendingInitialization | null = null

  /** Recognitions keyed by their correlation identifier. */
  private readonly pendingRecognitions = new Map<string, PendingRecognition>()

  /**
   * Create a session.
   *
   * No worker is created until the first {@link OCRWorkerSession.initialize} or
   * {@link OCRWorkerSession.recognize} call, so constructing a session is cheap
   * and side-effect free.
   *
   * Args:
   *   engineId: Identifier of the engine the session will load.
   *   options: Worker factory and request-id generator.
   */
  constructor(engineId: OCREngineId, options: OCRWorkerSessionOptions) {
    this.engineId = engineId
    this.createWorker = options.createWorker
    this.createRequestId = options.createRequestId
  }

  /** Whether the current worker has finished initializing the engine. */
  get isInitialized(): boolean {
    return this.initialized
  }

  /**
   * Load the engine and resolve once the worker reports readiness.
   *
   * The worker is created on the first call and reused afterwards. Calling
   * `initialize` on an already initialized session is a no-op, and overlapping
   * calls share a single in-flight initialization, so the engine is loaded at
   * most once per worker. When calls overlap, only the progress callback of the
   * first one is used.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   *
   * Raises:
   *   OCROrchestratorError: When the engine cannot be loaded. The code is
   *     `initialization_failed`; or when the session is released while the
   *     initialization is in flight. The code is `aborted`.
   */
  initialize(onProgress?: OCRProgressCallback): Promise<void> {
    if (this.initialized) {
      return Promise.resolve()
    }

    const pending = this.pendingInitialization
    if (pending) {
      return pending.promise
    }

    let worker: Worker
    try {
      worker = this.ensureWorker()
    } catch (error) {
      return Promise.reject(
        new OCROrchestratorError(
          'initialization_failed',
          `Failed to initialize the OCR engine: ${describeError(error)}`,
        ),
      )
    }

    let resolveInitialization: () => void = () => undefined
    let rejectInitialization: (error: OCROrchestratorError) => void = () => undefined
    const promise = new Promise<void>((resolve, reject) => {
      resolveInitialization = resolve
      rejectInitialization = reject
    })
    const initialization: PendingInitialization = {
      onProgress,
      resolve: resolveInitialization,
      reject: rejectInitialization,
      promise,
    }
    this.pendingInitialization = initialization

    try {
      postOCRWorkerRequest(worker, { type: 'init', engineId: this.engineId })
    } catch (error) {
      if (this.pendingInitialization === initialization) {
        this.pendingInitialization = null
      }
      rejectInitialization(
        new OCROrchestratorError(
          'initialization_failed',
          `Failed to initialize the OCR engine: ${describeError(error)}`,
        ),
      )
    }

    return promise
  }

  /**
   * Recognize a single image with the shared engine.
   *
   * The original encoded bytes are read once and transferred to the worker. The
   * optional preprocessing mode is forwarded to the worker for this run only;
   * when it is `undefined` the request omits the field, so the engine keeps its
   * configured mode.
   *
   * Args:
   *   image: Original image to recognize.
   *   preprocessingEnabled: Optional per-run preprocessing override.
   *
   * Returns:
   *   A promise resolving to the recognized document.
   *
   * Raises:
   *   OCROrchestratorError: When the request cannot be sent (`recognition_failed`)
   *     or when the session is released while the image bytes are being read
   *     (`aborted`). A raw error from reading the bytes is propagated unchanged.
   */
  async recognize(image: OCRImageSource, preprocessingEnabled?: boolean): Promise<OCRDocument> {
    const worker = this.ensureWorker()
    const id = this.createRequestId()
    const payload = await buildBufferImage(image)

    // Reading the image bytes is asynchronous, so the session may have been
    // released while it was in flight. In that case there is no worker left to
    // recognize on, and rejecting here keeps the caller from waiting on a
    // recognition that will never be answered.
    if (this.worker !== worker) {
      throw abortedError()
    }

    return new Promise<OCRDocument>((resolve, reject) => {
      this.pendingRecognitions.set(id, { resolve, reject })

      try {
        const request: OCRWorkerRecognizeRequest =
          preprocessingEnabled === undefined
            ? { type: 'recognize', id, image: payload }
            : { type: 'recognize', id, image: payload, preprocessingEnabled }
        postOCRWorkerRequest(worker, request)
      } catch (error) {
        this.pendingRecognitions.delete(id)
        reject(new OCROrchestratorError('recognition_failed', describeError(error)))
      }
    })
  }

  /**
   * Release the worker and reject everything that is still in flight.
   *
   * The worker is notified through the typed protocol so that it can release
   * the engine and close itself, so no engine instance is left alive. The
   * session can be used again afterwards: the next
   * {@link OCRWorkerSession.initialize} call creates a fresh worker. Calling
   * `terminate` on a session without a worker is a no-op.
   *
   * Returns:
   *   A promise that resolves once the shutdown request has been handed to the
   *   worker. The protocol has no shutdown acknowledgement, so the worker
   *   thread is not stopped synchronously and the typed `terminate` message is
   *   never lost.
   */
  terminate(): Promise<void> {
    const worker = this.worker
    const pendingInitialization = this.pendingInitialization
    const pendingRecognitions = [...this.pendingRecognitions.values()]

    this.worker = null
    this.initialized = false
    this.pendingInitialization = null
    this.pendingRecognitions.clear()

    const aborted = abortedError()
    pendingInitialization?.reject(aborted)
    for (const pending of pendingRecognitions) {
      pending.reject(aborted)
    }

    this.detachWorker(worker)
    return Promise.resolve()
  }

  /** Return the shared worker, creating and subscribing it on first use. */
  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = this.createWorker(this.engineId)
      worker.addEventListener('message', this.handleMessage)
      // A worker can die before it ever answers `init`, for example when it
      // cannot load its bundle or the ONNX Runtime WASM runtime. Without these
      // listeners the pending initialization (and every pending recognition)
      // would wait forever instead of failing with a diagnosable reason.
      worker.addEventListener('error', this.handleWorkerError)
      worker.addEventListener('messageerror', this.handleWorkerMessageError)
      this.worker = worker
    }
    return this.worker
  }

  /** Fail every pending request when the worker reports a fatal error. */
  private readonly handleWorkerError = (event: Event): void => {
    this.failWorkerRequests(describeWorkerFailure(event))
  }

  /** Fail every pending request when a worker message cannot be deserialized. */
  private readonly handleWorkerMessageError = (event: Event): void => {
    this.failWorkerRequests(describeWorkerFailure(event))
  }

  /**
   * Reject the pending initialization and recognitions of a failed worker.
   *
   * A worker that crashed cannot serve any in-flight request, so every waiting
   * promise is rejected with a typed error instead of hanging, and the dead
   * worker is detached so the next run starts from a clean state.
   *
   * Args:
   *   reason: Human-readable description of the worker failure.
   */
  private failWorkerRequests(reason: string): void {
    const worker = this.worker
    if (!worker) {
      return
    }

    const pendingInitialization = this.pendingInitialization
    const pendingRecognitions = [...this.pendingRecognitions.values()]
    this.worker = null
    this.initialized = false
    this.pendingInitialization = null
    this.pendingRecognitions.clear()

    pendingInitialization?.reject(
      new OCROrchestratorError(
        'initialization_failed',
        `The OCR worker failed before the engine was ready: ${reason}`,
      ),
    )
    for (const pending of pendingRecognitions) {
      pending.reject(
        new OCROrchestratorError(
          'recognition_failed',
          `The OCR worker failed while recognizing an image: ${reason}`,
        ),
      )
    }

    this.detachWorker(worker)
  }

  /** Remove the listeners of a released worker and ask it to close itself. */
  private detachWorker(worker: Worker | null): void {
    if (!worker) {
      return
    }

    worker.removeEventListener('message', this.handleMessage)
    worker.removeEventListener('error', this.handleWorkerError)
    worker.removeEventListener('messageerror', this.handleWorkerMessageError)

    try {
      // The worker releases the engine and closes itself once it handles this
      // message, so the engine is never released by killing the thread.
      postOCRWorkerRequest(worker, { type: 'terminate' })
    } catch {
      // The worker is being stopped anyway; a failed notification is ignored.
    }
  }

  /** Route a message from the worker to the waiting promise. */
  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    if (!isOCRWorkerResponse(event.data)) {
      return
    }
    this.dispatchResponse(event.data)
  }

  /** Apply a validated worker response to the session state. */
  private dispatchResponse(response: OCRWorkerResponse): void {
    switch (response.type) {
      case 'ready': {
        this.initialized = true
        this.pendingInitialization?.resolve()
        this.pendingInitialization = null
        return
      }

      case 'result': {
        const pending = this.pendingRecognitions.get(response.id)
        if (!pending) {
          return
        }
        this.pendingRecognitions.delete(response.id)
        pending.resolve(response.document)
        return
      }

      case 'progress': {
        // Only initialization progress is forwarded: the batch progress
        // published by the caller already reports the current document and the
        // finished fraction, so the raw per-document fraction is not surfaced
        // separately.
        if (response.id === null) {
          this.pendingInitialization?.onProgress?.(response.progress)
        }
        return
      }

      case 'error': {
        const error = new OCROrchestratorError(response.error.code, response.error.message)
        if (response.id === null) {
          this.pendingInitialization?.reject(error)
          this.pendingInitialization = null
        } else {
          const pending = this.pendingRecognitions.get(response.id)
          if (pending) {
            this.pendingRecognitions.delete(response.id)
            pending.reject(error)
          }
        }
      }
    }
  }
}

/** Send a request to the worker, transferring any image payload. */
function postOCRWorkerRequest(worker: Worker, request: OCRWorkerRequest): void {
  worker.postMessage(request, getOCRWorkerRequestTransferables(request))
}
