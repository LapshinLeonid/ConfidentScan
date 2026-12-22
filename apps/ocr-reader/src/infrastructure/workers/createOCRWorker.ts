/**
 * Main-thread factory for the neutral OCR Web Worker of the OCR Reader.
 *
 * `createOCRWorker` instantiates the worker as an ES module so that Vite
 * bundles `ocr.worker.ts` and its dependencies. The worker is created lazily by
 * the caller, so this module never touches the worker global scope on import.
 */

import type { OCREngineId } from '@confidentscan/ocr-core'

/** Options that tune how the OCR Web Worker is created. */
export interface CreateOCRWorkerOptions {
  /** Name assigned to the worker for easier identification in DevTools. */
  readonly name?: string

  /**
   * Identifier of the OCR engine the worker will load.
   *
   * The value is only used to give the worker a descriptive name; the engine
   * itself is selected later through the typed `init` request, so the worker
   * stays engine-agnostic.
   */
  readonly engineId?: OCREngineId

  /**
   * Custom worker constructor.
   *
   * Primarily useful in tests; production code should rely on the browser
   * `Worker` implementation.
   */
  readonly workerFactory?: (url: URL, options: WorkerOptions) => Worker
}

/**
 * Create the long-lived neutral OCR Web Worker.
 *
 * The worker is created as an ES module so Vite emits a worker bundle for
 * `ocr.worker.ts`. The `new URL(..., import.meta.url)` expression is written
 * literally so that Vite can statically detect and bundle the worker entry.
 *
 * Args:
 *   options: Optional worker name and a custom constructor.
 *
 * Returns:
 *   A worker ready to receive OCR worker protocol messages.
 */
export function createOCRWorker(options: CreateOCRWorkerOptions = {}): Worker {
  const name = options.name ?? describeWorkerName(options.engineId)

  if (options.workerFactory) {
    return options.workerFactory(new URL('./ocr.worker.ts', import.meta.url), {
      type: 'module',
      name,
    })
  }

  return new Worker(new URL('./ocr.worker.ts', import.meta.url), { type: 'module', name })
}

/**
 * Build the default name of the OCR worker.
 *
 * Args:
 *   engineId: Identifier of the engine the worker will load, if known.
 *
 * Returns:
 *   `ocr-worker` when no engine is known, otherwise `ocr-worker-<engineId>`.
 */
function describeWorkerName(engineId: OCREngineId | undefined): string {
  return engineId ? `ocr-worker-${engineId}` : 'ocr-worker'
}
