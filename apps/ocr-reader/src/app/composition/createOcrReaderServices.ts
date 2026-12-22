import { OCROrchestrator, type OCREngineId } from '@confidentscan/ocr-core'

import type { ReaderRecognitionPort } from '../../application/ports/ReaderRecognition.ts'
import { createReaderTasks } from '../../application/services/createReaderTasks.ts'
import { createOCRWorker } from '../../infrastructure/workers/createOCRWorker.ts'
import { createUniqueId } from '../../shared/utils/id.ts'

/**
 * Production services of a single OCR Reader session.
 *
 * The graph is created once per app/session instance (never per render), so its
 * services keep their identity across re-renders. It exposes the reader upload
 * service and the narrow recognition port the state controller drives, so the
 * controller never builds a worker or a service itself.
 */
export interface OcrReaderServices extends ReaderRecognitionPort {
  /** Upload service that turns the selected files into reader tasks. */
  readonly createTasks: typeof createReaderTasks
}

/** Options that tune how the reader service graph is assembled. */
export interface CreateOcrReaderServicesOptions {
  /**
   * Factory that creates the OCR Web Worker for a given engine.
   *
   * Defaults to the Reader worker factory bound to `ocr.worker.ts`. The
   * override exists so tests can drive the graph with a fake worker that never
   * loads an engine.
   */
  readonly createWorker?: (engineId: OCREngineId) => Worker
}

/**
 * Assemble the production main-thread services of an OCR Reader session.
 *
 * The public neutral `OCROrchestrator` of `@confidentscan/ocr-core` is wired to the
 * Reader worker factory and the shared unique-id generator, and its neutral
 * operations are exposed as the reader's upload and recognition services. The
 * Medical Parser adapter is deliberately not imported: the Reader drives the
 * neutral orchestration directly.
 *
 * No worker is created and no engine is loaded while the graph is assembled:
 * the orchestrator creates the worker lazily on the first `processTasks` or
 * `initializeEngine` call, so building the services is cheap and side-effect
 * free. The graph is not a singleton: every call returns a fresh, independent
 * instance that owns its own worker session.
 *
 * Args:
 *   options: Optional worker-factory override, primarily for tests.
 *
 * Returns:
 *   A fresh, independent {@link OcrReaderServices} graph.
 */
export function createOcrReaderServices(
  options: CreateOcrReaderServicesOptions = {},
): OcrReaderServices {
  const createWorker = options.createWorker ?? ((engineId) => createOCRWorker({ engineId }))
  const orchestrator = new OCROrchestrator({
    createWorker,
    createRequestId: createUniqueId,
  })

  return {
    createTasks: createReaderTasks,
    processTasks: (tasks, processOptions) => orchestrator.processTasks(tasks, processOptions),
    initializeEngine: (engineId, onProgress) => orchestrator.initializeEngine(engineId, onProgress),
    terminate: () => orchestrator.terminate(),
  }
}
