/**
 * Main-thread composition root of the Medical Parser.
 *
 * This module is the only place that wires the production main-thread graph:
 * it chooses the concrete Medical Parser worker factory and binds it to
 * `ocr.worker.ts` through the neutral OCR orchestrator, adapts that neutral
 * orchestrator onto the Medical Parser document model, and assembles the batch
 * processor, the SheetJS-backed Excel exporter and the diagnostics service. The
 * worker-side graph (`ocr.worker.ts` + `ocrEngineFactories.ts`) stays a
 * separate composition root, so the two never share an eager worker and neither
 * is created at import time.
 *
 * The composition is not a global container or singleton: every call returns a
 * fresh, independent graph that owns its own worker session, so two sessions
 * never share a worker or a batch. The returned {@link MedicalParserServices.dispose}
 * is the single owner of the worker's final release; a session calls it once
 * the app unmounts.
 */

import { OCROrchestrator as NeutralOCROrchestrator } from '@confidentscan/ocr-core'

import {
  BatchProcessingService,
  type BatchProcessor,
} from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { createDocuments } from '@/application/services/DocumentService.ts'
import { ExcelExportService } from '@/application/services/ExcelExportService.ts'
import { OCROrchestrator } from '@/application/services/OCROrchestrator.ts'
import type { BatchUploadResult } from '@/application/types/BatchUploadResult.ts'
import type { OCREngineId, OCRProgressCallback } from '@confidentscan/ocr-core'
import { SheetJSExporter } from '@/infrastructure/excel/SheetJSExporter.ts'
import { createOCRWorker } from '@/infrastructure/workers/createOCRWorker.ts'
import { createUniqueId } from '@/shared/utils/id.ts'

/**
 * Production services of a single Medical Parser session.
 *
 * The graph is created once per app/session instance (never per render), so its
 * services keep their identity across re-renders. The {@link dispose} operation
 * is the single owner of the worker's final release: a session calls it once
 * the app unmounts, whether or not a batch ever ran, so a preloaded engine is
 * released too.
 */
export interface MedicalParserServices {
  /** Upload service that turns the selected files into documents. */
  readonly createDocuments: (files: readonly File[]) => Promise<BatchUploadResult>

  /** Batch processor that recognizes and analyzes the documents. */
  readonly batchProcessor: BatchProcessor

  /**
   * Load the selected OCR engine ahead of a run.
   *
   * Provided separately from the processor so the state layer depends on the
   * load operation instead of an optional processor method.
   */
  readonly loadEngine: (engineId: OCREngineId, onProgress?: OCRProgressCallback) => Promise<void>

  /**
   * Release the OCR engine and stop the worker.
   *
   * A no-op when no engine was ever loaded, and safe to call more than once, so
   * a session can release the worker on unmount unconditionally.
   */
  readonly dispose: () => Promise<void>

  /** Excel export service backed by the real SheetJS exporter. */
  readonly excelExportService: ExcelExportService

  /** Diagnostics service that renders the report of a finished job. */
  readonly diagnosticsService: DiagnosticsService
}

/**
 * Assemble the production main-thread services of a Medical Parser session.
 *
 * No worker is created and no engine is loaded while the graph is assembled:
 * the neutral orchestrator creates the worker lazily on the first
 * {@link MedicalParserServices.loadEngine} or batch call, so building the
 * services is cheap and side-effect free.
 *
 * Returns:
 *   A fresh, independent {@link MedicalParserServices} graph.
 */
export function createMedicalParserServices(): MedicalParserServices {
  const neutralOrchestrator = new NeutralOCROrchestrator({
    createWorker: (engineId) => createOCRWorker({ engineId }),
    createRequestId: createUniqueId,
  })
  const orchestrator = new OCROrchestrator({ orchestrator: neutralOrchestrator })
  const batchProcessor = new BatchProcessingService({ orchestrator })
  const excelExportService = new ExcelExportService(new SheetJSExporter())
  const diagnosticsService = new DiagnosticsService()

  return {
    createDocuments,
    batchProcessor,
    loadEngine: (engineId, onProgress) => orchestrator.initializeEngine(engineId, onProgress),
    dispose: () => orchestrator.terminate(),
    excelExportService,
    diagnosticsService,
  }
}
