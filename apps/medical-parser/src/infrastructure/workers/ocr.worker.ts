/**
 * Entry point of the OCR Web Worker.
 *
 * The worker is a thin bootstrap around {@link OCRWorkerRuntime}: it adapts the
 * real `DedicatedWorkerGlobalScope` to the {@link OCRWorkerScope} contract and
 * routes incoming messages to the runtime, which owns the Tesseract.js engine.
 * The worker is created as an ES module (`{ type: 'module' }`) so that the
 * Tesseract.js dependencies are bundled by Vite.
 *
 * This file must be loaded as a Worker, never imported by the main thread.
 */

import { OCRWorkerRuntime } from '@confidentscan/ocr-core'

import { createOCREngine } from '@/infrastructure/workers/ocrEngineFactories.ts'

/** Minimal surface of the worker global scope used by this bootstrap. */
interface OCRWorkerGlobalScope {
  /** Send a response to the main thread. */
  postMessage(message: unknown): void

  /** Stop the worker. */
  close(): void

  /** Subscribe to incoming messages from the main thread. */
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void
}

const workerScope = self as unknown as OCRWorkerGlobalScope

const runtime = new OCRWorkerRuntime(
  {
    postMessage: (message) => workerScope.postMessage(message),
    close: () => workerScope.close(),
  },
  createOCREngine,
)

workerScope.addEventListener('message', (event) => {
  void runtime.handleMessage(event.data)
})
