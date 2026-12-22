import type { ChromiumLauncherLike, UploadPlanEntry } from './browser.mjs'

/** Path of the recognition-probe page relative to the application base URL. */
export declare const RECOGNITION_PROBE_PAGE_PATH: string

/** Identifier of the file input the probe page exposes to Playwright. */
export declare const RECOGNITION_PROBE_FILE_INPUT_ID: string

/** Readiness marker of the probe page. */
export declare const RECOGNITION_PROBE_READY_MARKER: string

/** Result marker carried by a successful probe run. */
export declare const RECOGNITION_PROBE_RESULT_MARKER: string

/** Default layout mode the probe requests when the caller does not choose one. */
export declare const DEFAULT_PROBE_LAYOUT_MODE: string

/** Default preprocessing mode the probe requests when the caller does not choose one. */
export declare const DEFAULT_PROBE_PREPROCESSING_ENABLED: boolean

/** Performance figures measured by the probe stage. */
export interface ProbePerformance {
  /** Engine initialization time in milliseconds. */
  readonly initializationMs: number

  /** Wall-clock duration of the whole batch, in milliseconds. */
  readonly totalProcessingMs: number

  /** Peak JavaScript heap usage in bytes, or `null`. */
  readonly peakMemoryBytes: number | null

  /** Per-image processing durations in milliseconds. */
  readonly perImageDurations: readonly number[]
}

/** Result of a successful probe stage run. */
export interface ProbeStageResult {
  /** Identifier of the engine the run actually used. */
  readonly engineId: string

  /** Whether the run actually preprocessed the images. */
  readonly preprocessingEnabled: boolean

  /** Layout source the run actually used. */
  readonly layoutMode: string

  /** Number of documents processed, successful or not. */
  readonly processedCount: number

  /** Number of documents processed successfully. */
  readonly succeededCount: number

  /** Number of documents that failed processing. */
  readonly failedCount: number

  /** Measured performance of the run. */
  readonly performance: ProbePerformance
}

/** Options of {@link runProbeStage}. */
export interface RunProbeStageOptions {
  /** Base URL of the deployed application. */
  readonly appUrl: string

  /** Ordered upload plan. */
  readonly plan: readonly UploadPlanEntry[]

  /** Identifier of the OCR engine to recognize with. */
  readonly engineId: string

  /** Whether image preprocessing runs before OCR. */
  readonly preprocessingEnabled?: boolean

  /** Layout source used to reconstruct the document structure. */
  readonly layoutMode?: string

  /**
   * Absolute directory of the built tooling bundle to serve on a loopback
   * server. When set, the probe page is served from that directory and the OCR
   * runtime assets are proxied to {@link RunProbeStageOptions.appUrl}.
   */
  readonly probeDir?: string

  /**
   * Base URL the probe page is loaded from. Used only when
   * {@link RunProbeStageOptions.probeDir} is not set; defaults to `appUrl`.
   */
  readonly probeBaseUrl?: string

  /** Absolute path the produced workbook is saved to. */
  readonly downloadPath?: string

  /** Absolute path the diagnostic report is saved to. */
  readonly diagnosticsPath?: string

  /** Timeout of the navigation and selector waits, in milliseconds. */
  readonly timeoutMs?: number

  /** Timeout of the recognition run, in milliseconds. */
  readonly processingTimeoutMs?: number

  /** Timeout of the engine initialization wait, in milliseconds. */
  readonly engineInitTimeoutMs?: number

  /** Chromium launcher; defaults to `playwright-core`. */
  readonly chromium?: ChromiumLauncherLike
}

/**
 * Resolve the absolute URL of the recognition-probe page from the application
 * base URL.
 */
export declare function recognitionProbeUrl(appUrl: string): string

/**
 * Run the whole probe stage against the deployed application.
 *
 * Raises:
 *   UploadStageError: On any failure of the stage.
 */
export declare function runProbeStage(options: RunProbeStageOptions): Promise<ProbeStageResult>
