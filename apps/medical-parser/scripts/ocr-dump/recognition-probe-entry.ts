/**
 * Diagnostic page entrypoint of the isolated recognition probe.
 *
 * The Medical Parser production interface fixes its recognition policy to
 * PaddleOCR with image preprocessing enabled and deliberately offers no engine,
 * preprocessing or diagnostics control. The comparative and diagnostic
 * scenarios still need to exercise several engines and preprocessing modes and
 * to collect the diagnostic report, so this unlisted diagnostic page exists as
 * a development and testing entry point outside the product flow.
 *
 * The page contains only a file input for Playwright and this external module
 * script: no React, no application component and no link from the main SPA. It
 * never reimplements the OCR pipeline: it drives the very same composition the
 * application uses (`createMedicalParserServices`), so the recognition,
 * structural analysis, field extraction, Excel export and diagnostics report
 * are produced by the production services with an explicitly requested engine,
 * preprocessing mode and layout mode.
 *
 * Recognised text and the produced workbook never reach the console, the
 * browser storage or any network: the workbook and the diagnostic report are
 * only offered as downloads to the caller, which in the diagnostic workflow is
 * a Playwright download capture. The summary returned to the caller carries
 * only technical counters, timings and the requested configuration.
 */

import { createMedicalParserServices } from '@/app/composition/createMedicalParserServices.ts'
import { summarizeProcessingJob } from '@/domain/document/index.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'
import type { OCREngineId } from '@confidentscan/ocr-core'

/** Identifier of the file input the page exposes to Playwright. */
export const RECOGNITION_PROBE_FILE_INPUT_ID = 'recognition-probe-files'

/** Marker set on `window` once the probe page is ready to accept a run. */
export const RECOGNITION_PROBE_READY_MARKER = 'recognition-probe-ready'

/** Stable marker carried by a successful probe result. */
export const RECOGNITION_PROBE_RESULT_MARKER = 'recognition-probe-result'

/** File name offered to the browser for the produced workbook. */
export const RECOGNITION_PROBE_WORKBOOK_FILE_NAME = 'recognition-probe.xlsx'

/** File name offered to the browser for the produced diagnostic report. */
export const RECOGNITION_PROBE_DIAGNOSTICS_FILE_NAME = 'recognition-probe-diagnostics.txt'

/**
 * Explicit configuration of a single recognition probe run.
 *
 * The values are handed to the production services, so the probe exercises the
 * exact engine, preprocessing mode and layout mode the caller asked for; an
 * engine the build does not offer fails the run instead of silently falling
 * back to another engine.
 */
export interface RecognitionProbeConfig {
  /** Identifier of the OCR engine to recognize with. */
  readonly engineId: OCREngineId

  /** Whether image preprocessing runs before OCR. */
  readonly preprocessingEnabled: boolean

  /** Layout source used to reconstruct the document structure. */
  readonly layoutMode: LayoutMode
}

/** Technical summary of a single recognition probe run. */
export interface RecognitionProbeResult {
  /** Readiness/identity marker of the probe page. */
  readonly marker: string

  /** Build-time application version (`APP_VERSION`). */
  readonly appVersion: string

  /** Build-time application commit (`APP_COMMIT`). */
  readonly appCommit: string

  /** Identifier of the engine the run actually used. */
  readonly engineId: OCREngineId

  /** Whether the run actually preprocessed the images. */
  readonly preprocessingEnabled: boolean

  /** Layout source the run actually used. */
  readonly layoutMode: LayoutMode

  /** Number of documents processed, successful or not. */
  readonly processedCount: number

  /** Number of documents processed successfully. */
  readonly succeededCount: number

  /** Number of documents that failed processing. */
  readonly failedCount: number

  /** Time spent loading the engine, in milliseconds. */
  readonly initializationMs: number

  /** Time spent processing the whole batch, in milliseconds. */
  readonly totalProcessingMs: number

  /** Per-document processing durations, in milliseconds. */
  readonly perImageDurations: readonly number[]

  /** Peak JavaScript heap usage observed during the run, or `null`. */
  readonly peakMemoryBytes: number | null
}

declare global {
  /**
   * Non-standard Chromium heap statistics used to sample the peak memory usage
   * of a probe run. Declared here because the standard DOM library does not
   * include it; the reader tolerates its absence.
   */
  interface Performance {
    readonly memory?: {
      readonly usedJSHeapSize?: number
    }
  }

  interface Window {
    /** Set to `true` once the probe page has wired its runner. */
    __RECOGNITION_PROBE_READY__?: boolean

    /** Readiness marker of the probe page. */
    __RECOGNITION_PROBE_MARKER__?: string

    /**
     * Run the probe over the files selected in the page's file input.
     *
     * Args:
     *   config: Engine, preprocessing and layout configuration to run with.
     *
     * Returns:
     *   A promise resolving to the technical summary, or rejecting with a
     *   human-readable reason when no file was selected or the run fails.
     */
    runRecognitionProbe?: (config: RecognitionProbeConfig) => Promise<RecognitionProbeResult>

    /** Download the workbook produced by the last run. */
    exportRecognitionWorkbook?: () => void

    /** Download the diagnostic report produced by the last run. */
    exportRecognitionDiagnostics?: () => void
  }
}

/** Workbook produced by the last run, or `null` before a successful run. */
let lastWorkbookBlob: Blob | null = null

/** Diagnostic report produced by the last run, or `null`. */
let lastDiagnosticsBlob: Blob | null = null

/**
 * Read the files currently selected in the page's file input.
 *
 * Returns:
 *   The selected files, in selection order.
 *
 * Raises:
 *   Error: When the file input is missing or no file has been selected.
 */
function readSelectedFiles(): File[] {
  const input = document.getElementById(RECOGNITION_PROBE_FILE_INPUT_ID)
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`The probe page has no file input named '${RECOGNITION_PROBE_FILE_INPUT_ID}'`)
  }

  const files = input.files
  if (!files || files.length === 0) {
    throw new Error('The probe page has no selected files')
  }

  const selected: File[] = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files.item(index)
    if (file) {
      selected.push(file)
    }
  }

  if (selected.length === 0) {
    throw new Error('The probe page has no readable files')
  }

  return selected
}

/** Sample the current JavaScript heap usage, or `null` when unavailable. */
function readHeapBytes(): number | null {
  const memory = performance.memory
  return memory && typeof memory.usedJSHeapSize === 'number' ? memory.usedJSHeapSize : null
}

/**
 * Run the recognition probe over the selected files.
 *
 * Args:
 *   config: Engine, preprocessing and layout configuration to run with.
 *
 * Returns:
 *   A promise resolving to the technical summary of the run.
 *
 * Raises:
 *   Error: When no file was selected, no document was accepted or the run
 *     fails.
 */
async function runRecognitionProbe(
  config: RecognitionProbeConfig,
): Promise<RecognitionProbeResult> {
  const files = readSelectedFiles()
  const services = createMedicalParserServices()

  try {
    const upload = await services.createDocuments(files)
    if (upload.documents.length === 0) {
      throw new Error('The probe page accepted no document from the selected files')
    }

    const initializationStartedAt = performance.now()
    await services.loadEngine(config.engineId)
    const initializationMs = performance.now() - initializationStartedAt

    const completionMarks: number[] = []
    let lastCompleted = 0
    let peakMemoryBytes: number | null = null

    const processingStartedAt = performance.now()
    const job = await services.batchProcessor.process(upload.documents, {
      engineId: config.engineId,
      preprocessingEnabled: config.preprocessingEnabled,
      layoutMode: config.layoutMode,
      onProgress: (progress) => {
        const heap = readHeapBytes()
        if (heap !== null) {
          peakMemoryBytes = peakMemoryBytes === null ? heap : Math.max(peakMemoryBytes, heap)
        }
        while (lastCompleted < progress.completedCount) {
          completionMarks.push(performance.now() - processingStartedAt)
          lastCompleted += 1
        }
      },
    })
    const totalProcessingMs = performance.now() - processingStartedAt

    const perImageDurations: number[] = []
    let previous = 0
    for (const mark of completionMarks) {
      perImageDurations.push(mark - previous)
      previous = mark
    }

    lastWorkbookBlob = services.excelExportService.toBlobFromJob(job)
    lastDiagnosticsBlob = services.diagnosticsService.toBlobFromJob(job)

    const summary = summarizeProcessingJob(job.results)

    // Report what the run actually used, not what was requested: the job
    // records the preprocessing mode and the layout source it applied, so a run
    // that silently fell back to another mode is surfaced instead of being
    // presented as the requested configuration. The engine is not recorded on
    // the job; `loadEngine` either loaded exactly the requested engine or threw,
    // so the requested engine is the one the run used.
    return {
      marker: RECOGNITION_PROBE_RESULT_MARKER,
      appVersion: APP_VERSION,
      appCommit: APP_COMMIT,
      engineId: config.engineId,
      preprocessingEnabled: job.preprocessingEnabled ?? config.preprocessingEnabled,
      layoutMode: job.layoutMode ?? config.layoutMode,
      processedCount: summary.total,
      succeededCount: summary.completed,
      failedCount: summary.failed,
      initializationMs,
      totalProcessingMs,
      perImageDurations,
      peakMemoryBytes,
    }
  } finally {
    await services.dispose()
  }
}

/**
 * Download a stored blob through a temporary anchor and free its object URL.
 *
 * Args:
 *   blob: Binary content to offer to the browser.
 *   fileName: Name the browser should suggest for the downloaded file.
 */
function downloadBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob)

  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = fileName
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.append(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

/** Download the workbook produced by the last run. */
function exportRecognitionWorkbook(): void {
  if (lastWorkbookBlob === null) {
    throw new Error('The probe page has no workbook to download')
  }
  downloadBlob(lastWorkbookBlob, RECOGNITION_PROBE_WORKBOOK_FILE_NAME)
}

/** Download the diagnostic report produced by the last run. */
function exportRecognitionDiagnostics(): void {
  if (lastDiagnosticsBlob === null) {
    throw new Error('The probe page has no diagnostic report to download')
  }
  downloadBlob(lastDiagnosticsBlob, RECOGNITION_PROBE_DIAGNOSTICS_FILE_NAME)
}

window.__RECOGNITION_PROBE_MARKER__ = RECOGNITION_PROBE_READY_MARKER
window.runRecognitionProbe = runRecognitionProbe
window.exportRecognitionWorkbook = exportRecognitionWorkbook
window.exportRecognitionDiagnostics = exportRecognitionDiagnostics
window.__RECOGNITION_PROBE_READY__ = true
