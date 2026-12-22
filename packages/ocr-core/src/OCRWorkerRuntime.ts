/**
 * Lifecycle and message handling of the OCR Web Worker.
 *
 * This module contains the logic of the worker separately from its bootstrap
 * (the application worker entry point) so that it can be driven by a
 * lightweight fake scope in tests without a real Web Worker environment. The
 * runtime owns a single long-lived {@link OCREngine}: the first `init` request
 * creates and initializes it, every subsequent `recognize` request reuses it,
 * and a `terminate` request releases it.
 *
 * Requests are processed strictly in order. Serializing them keeps the engine
 * state and the progress channel consistent, so a `terminate` that follows an
 * in-flight `recognize` always runs after that recognition has finished and can
 * never leak the engine.
 */

import type { OCREngine } from './OCREngine.ts'
import { DEFAULT_OCR_ENGINE_ID, type OCREngineId } from './OCREngineRegistry.ts'
import type { OCRError, OCRErrorCode } from './OCRError.ts'
import { isOCRError } from './OCRError.ts'
import type { OCRImageSource } from './OCRImage.ts'
import type { OCRProgress } from './OCRProgress.ts'
import type { OCRWorkerImage, OCRWorkerResponse } from './OCRWorkerProtocol.ts'
import { isOCRWorkerRequest } from './OCRWorkerProtocol.ts'

/**
 * Minimal surface of a worker global scope used by {@link OCRWorkerRuntime}.
 *
 * Declared structurally so the runtime can be tested with a fake scope and so
 * the bootstrap can adapt the real `DedicatedWorkerGlobalScope`.
 */
export interface OCRWorkerScope {
  /** Send a response to the main thread. */
  postMessage(message: OCRWorkerResponse): void

  /** Stop the worker; called after the engine has been released. */
  close?(): void
}

/**
 * Creates the OCR engine owned by the worker for the given engine id.
 *
 * The factory may resolve the engine asynchronously, so a concrete factory can
 * load the engine module on demand (a dynamic `import()`) instead of pulling
 * every engine into the worker bootstrap chunk.
 */
export type OCREngineFactory = (engineId: OCREngineId) => OCREngine | Promise<OCREngine>

/** Turn an unknown thrown value into a human-readable message. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Convert an unknown thrown value into an {@link OCRError}.

 * A value that already satisfies the OCR error contract (such as a
 * `TesseractEngineError`) is passed through; any other value is wrapped with the
 * supplied fallback code.
 *
 * Args:
 *   error: Value thrown by the engine.
 *   fallback: Code used when the value is not an {@link OCRError}.
 *
 * Returns:
 *   A structured OCR error suitable for the main thread.
 */
function toOCRError(error: unknown, fallback: OCRErrorCode): OCRError {
  if (isOCRError(error)) {
    return error
  }

  return { code: fallback, message: describeError(error) }
}

/**
 * Rebuild the engine input from a transferred image payload.
 *
 * A bitmap is handed to the engine as-is, because the engine already knows how
 * to rasterize it. A buffer is wrapped into an {@link ImageSource} that keeps
 * the original bytes and metadata, so the recognized block coordinates stay in
 * the coordinate system of the original image.
 *
 * Args:
 *   image: Image payload received from the main thread.
 *
 * Returns:
 *   A value accepted by {@link OCREngine.recognize}.
 */
function toEngineImage(image: OCRWorkerImage): OCRImageSource | ImageBitmap {
  if (image.kind === 'bitmap') {
    return image.bitmap
  }

  return {
    id: image.id,
    name: image.name,
    blob: new Blob([image.buffer], { type: image.mimeType }),
    width: image.width,
    height: image.height,
    mimeType: image.mimeType,
  }
}

/**
 * Handles the typed OCR worker protocol over a worker scope.
 *
 * The runtime is engine-agnostic: it is constructed with an {@link OCREngineFactory},
 * which lets production code use `TesseractEngine` while tests inject a fake.
 */
export class OCRWorkerRuntime {
  /** Scope used to emit responses to the main thread. */
  private readonly scope: OCRWorkerScope

  /** Creates the engine on first use. */
  private readonly engineFactory: OCREngineFactory

  /** Long-lived engine, or `null` before initialization and after termination. */
  private engine: OCREngine | null = null

  /** Identifier of the engine currently owned by the worker, or `null`. */
  private engineId: OCREngineId | null = null

  /** Whether the current engine has already been initialized. */
  private initialized = false

  /** Tail of the request queue used to process requests in order. */
  private queue: Promise<void> = Promise.resolve()

  /** Whether `terminate` has been handled; further requests are ignored. */
  private closed = false

  constructor(scope: OCRWorkerScope, engineFactory: OCREngineFactory) {
    this.scope = scope
    this.engineFactory = engineFactory
  }

  /**
   * Process a single incoming message.
   *
   * Messages are queued, so they are handled one after another in arrival
   * order. A message that does not match the protocol is reported as an
   * `unknown_error` without stopping the worker.
   *
   * Args:
   *   data: Message payload received from the main thread.
   *
   * Returns:
   *   A promise that resolves once the message has been fully handled.
   */
  handleMessage(data: unknown): Promise<void> {
    const result = this.queue.then(() => this.dispatch(data))
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Route a validated message to its handler. */
  private async dispatch(data: unknown): Promise<void> {
    if (this.closed) {
      return
    }

    if (!isOCRWorkerRequest(data)) {
      this.postError(null, {
        code: 'unknown_error',
        message: 'Unrecognized OCR worker message',
      })
      return
    }

    switch (data.type) {
      case 'init':
        return this.handleInit(data.engineId ?? DEFAULT_OCR_ENGINE_ID)
      case 'recognize':
        return this.handleRecognize(data.id, data.image, data.preprocessingEnabled)
      case 'terminate':
        return this.handleTerminate()
    }
  }

  /**
   * Initialize the requested engine once and report readiness.
   *
   * When the request selects an engine other than the one currently owned, the
   * current engine is released first so that a single worker never mixes two
   * engines. Re-requesting the already loaded engine is a no-op beyond
   * re-reporting readiness.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   */
  private async handleInit(engineId: OCREngineId): Promise<void> {
    try {
      if (this.engine && this.engineId !== engineId) {
        await this.releaseEngine()
      }

      const engine = await this.ensureEngine(engineId)
      if (!this.initialized) {
        await engine.initialize((progress) => {
          this.postMessage({ type: 'progress', id: null, progress })
        })
        this.initialized = true
      }
      this.postMessage({ type: 'ready' })
    } catch (error) {
      this.postError(null, toOCRError(error, 'initialization_failed'))
    }
  }

  /**
   * Recognize a single image with the shared engine.
   *
   * The optional preprocessing mode from the request is forwarded to the
   * engine for this run only. When the request omits it, the engine keeps its
   * configured mode and the call is made without per-run options.
   *
   * Args:
   *   id: Correlation identifier of the request.
   *   image: Image payload to recognize.
   *   preprocessingEnabled: Optional per-run preprocessing override.
   */
  private async handleRecognize(
    id: string,
    image: OCRWorkerImage,
    preprocessingEnabled?: boolean,
  ): Promise<void> {
    try {
      const engine = await this.ensureEngine(this.engineId ?? DEFAULT_OCR_ENGINE_ID)
      const onProgress = (progress: OCRProgress): void => {
        this.postMessage({ type: 'progress', id, progress })
      }
      const engineImage = toEngineImage(image)
      const document =
        preprocessingEnabled === undefined
          ? await engine.recognize(engineImage, onProgress)
          : await engine.recognize(engineImage, onProgress, { preprocessingEnabled })
      this.postMessage({ type: 'result', id, document })
    } catch (error) {
      this.postError(id, toOCRError(error, 'recognition_failed'))
    }
  }

  /** Release the engine and stop the worker. */
  private async handleTerminate(): Promise<void> {
    await this.releaseEngine()
    this.closed = true
    this.scope.close?.()
  }

  /** Return the shared engine, creating it on first use for the given id. */
  private async ensureEngine(engineId: OCREngineId): Promise<OCREngine> {
    if (!this.engine) {
      this.engine = await this.engineFactory(engineId)
      this.engineId = engineId
    }
    return this.engine
  }

  /** Terminate the current engine, if any, ignoring release failures. */
  private async releaseEngine(): Promise<void> {
    const engine = this.engine
    this.engine = null
    this.engineId = null
    this.initialized = false

    if (!engine) {
      return
    }

    try {
      await engine.terminate()
    } catch {
      // Releasing resources is best-effort: the worker is being stopped anyway.
    }
  }

  /** Send a response unless the worker has already been stopped. */
  private postMessage(message: OCRWorkerResponse): void {
    if (this.closed) {
      return
    }
    this.scope.postMessage(message)
  }

  /** Send an error response unless the worker has already been stopped. */
  private postError(id: string | null, error: OCRError): void {
    this.postMessage({ type: 'error', id, error })
  }
}
