/** Version of the `detector-probe.json` schema produced by the probe stage. */
export declare const DETECTOR_PROBE_SCHEMA_VERSION: number

/** Stable identifier of the experiment the report describes. */
export declare const DETECTOR_PROBE_EXPERIMENT: string

/** File name of the probe report inside the engine run directory. */
export declare const DETECTOR_PROBE_REPORT_NAME: string

/** Path of the diagnostic probe page relative to the application base URL. */
export declare const DETECTOR_PROBE_PAGE_PATH: string

/** Identifier of the file input the probe page exposes to Playwright. */
export declare const DETECTOR_PROBE_FILE_INPUT_ID: string

/** Readiness marker of the probe page. */
export declare const DETECTOR_PROBE_READY_MARKER: string

/** Result marker of a successful probe run. */
export declare const DETECTOR_PROBE_RESULT_MARKER: string

/** Fixed configuration the diagnostic detector probe runs with. */
export declare const DETECTOR_PROBE_CONFIGURATION: {
  readonly preprocessingEnabled: true
  readonly layoutMode: 'tesseract'
  readonly detectorInputSizeOptions: {
    readonly upscaleFactor: 1.5
    readonly limitSideLength: 1920
    readonly sizeMultiple: 32
  }
  readonly recognizer: 'unchanged'
}

/** Version of the nested diagnosis recovery diagnostic record. */
export declare const DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION: number

/** Fixed distance policy of the diagnostic recovery. */
export declare const DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY: {
  readonly metric: 'levenshtein'
  readonly scope: 'adjacent-token-pair'
  readonly minStemLength: number
  readonly maxWordBudget: number
  readonly totalBudget: number
}

/** Statuses the nested diagnosis recovery record may carry. */
export declare const DETECTOR_PROBE_RECOVERY_STATUSES: readonly string[]

/** Reasons the nested diagnosis recovery record may carry. */
export declare const DETECTOR_PROBE_RECOVERY_REASONS: readonly string[]

/** Strict analyzer outcomes the nested record may carry. */
export declare const DETECTOR_PROBE_RECOVERY_STRICT_OUTCOMES: readonly string[]

/** Code-evidence values the nested record may carry. */
export declare const DETECTOR_PROBE_RECOVERY_CODE_EVIDENCE: readonly string[]

/** Stable status of a nested recovery record that failed validation. */
export declare const DETECTOR_PROBE_RECOVERY_INVALID_STATUS: string

/** Stable reason of a nested recovery record that failed validation. */
export declare const DETECTOR_PROBE_RECOVERY_INVALID_REASON: string

/**
 * Version of the nested diagnosis-line retry diagnostic record.
 *
 * The nested record is the only part of `detector-probe.json` that moved to
 * version 2; the outer report schema and the T38 recovery record keep their
 * version.
 */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION: number

/** Stable reason reported when the document inspector did not run. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON: string

/** Statuses the nested diagnosis-line retry record may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STATUSES: readonly string[]

/** Reasons the nested diagnosis-line retry record may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_REASONS: readonly string[]

/** Identifiers the three retry variants may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_IDS: readonly string[]

/** Statuses a retry variant may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_STATUSES: readonly string[]

/** Reasons a retry variant may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_REASONS: readonly string[]

/** Evidence-completeness values a retry variant may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_EVIDENCE: readonly string[]

/** Observed-code statuses a retry variant may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_CODE_STATUSES: readonly string[]

/** Strict analyzer outcomes a retry record may carry. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STRICT_OUTCOMES: readonly string[]

/** Stable status of a nested retry record that failed validation. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS: string

/** Stable reason of a nested retry record that failed validation. */
export declare const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_REASON: string

/** Stable status of a probe report. */
export type DetectorProbeStatus = 'completed' | 'partial' | 'error' | 'skipped'

/** Provenance outcome of a probe report. */
export type DetectorProbeProvenance = 'match' | 'mismatch' | 'unknown'

/** Outcome of a single probed document. */
export type DetectorProbeDocumentStatus = 'completed' | 'error'

/** One entry of the ordered upload plan the probe reuses from the dump. */
export interface DetectorProbePlanEntry {
  /** File name as written in the dump plan. */
  readonly file: string

  /** Absolute path of the image on disk. */
  readonly path: string
}

/** Identity of one ONNX model used by the diagnostic pass. */
export interface DetectorProbeModelReport {
  readonly role: string
  readonly id: string
  readonly sha256: string | null
  readonly byteLength: number | null
}

/** Description of the recognition dictionary used by the diagnostic pass. */
export interface DetectorProbeDictionaryReport {
  readonly size: number
  readonly useSpaceChar: boolean
  readonly sha256: string | null
}

/** Pixel dimensions of one raster of the diagnostic pass. */
export interface DetectorProbeRasterSize {
  readonly width: number
  readonly height: number
}

/** Actual preprocessing the diagnostic pass applied to one document. */
export interface DetectorProbePreprocessingReport {
  readonly applied: boolean
  readonly steps: readonly string[]
  readonly scale: number | null
  readonly sourceRaster: DetectorProbeRasterSize | null
  readonly analysisRaster: DetectorProbeRasterSize | null
  readonly outputRaster: DetectorProbeRasterSize | null
}

/** Configuration the standard text report stated for one document. */
export interface DetectorProbeDiagnosticsConfiguration {
  readonly preprocessingEnabled: boolean | null
  readonly layoutMode: string | null
}

/** Machine-readable extraction result of the control diagnostic pass. */
export interface DetectorProbeExtractionResult {
  readonly fullName: string | null
  readonly medicalHistory: string | null
  readonly inpatientDays: number | null
  readonly atrialFibrillationType: string | null
}

/** Diagnostic evidence for one fuzzily matched term pair of the recovery. */
export interface DetectorProbeDiagnosisRecoveryMatch {
  readonly tokens: readonly [string, string]
  readonly stems: readonly [string, string]
  readonly distances: readonly [number, number]
  readonly clauseIndex: number
}

/** Nested diagnosis recovery diagnostic record of one probed document. */
export interface DetectorProbeDiagnosisRecoveryReport {
  readonly schemaVersion: number
  readonly distancePolicy: typeof DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY
  readonly status: string
  readonly reason: string
  readonly strictOutcome: string | null
  readonly candidate: string | null
  readonly matches: readonly DetectorProbeDiagnosisRecoveryMatch[]
  readonly codeEvidence: string | null
}

/** First-pass geometry of the selected source line of a retry experiment. */
export interface DetectorProbeDiagnosisLineRetrySourceGeometry {
  readonly coordinateSpace: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly rotated: boolean
  readonly rotation: DetectorProbeDiagnosisLineRetryRotation | null
}

/** Oriented geometry of one re-read slice. */
export interface DetectorProbeDiagnosisLineRetryRotation {
  readonly angle: number
  readonly length: number
  readonly thickness: number
}

/** Diagnostic evidence of one retry variant. */
export interface DetectorProbeDiagnosisLineRetryVariantReport {
  readonly id: string
  readonly status: string
  readonly reason: string
  readonly coordinateSpace: string
  readonly inferenceAttempted: boolean
  readonly start: number | null
  readonly end: number | null
  readonly inputWidth: number
  readonly inputHeight: number
  readonly bounds: DetectorProbeDiagnosisLineRetryBounds | null
  readonly rotation: DetectorProbeDiagnosisLineRetryRotation | null
  readonly rawText: string | null
  readonly strictDiagnosticValue: string | null
  readonly observedCode: string | null
  readonly observedCodeStatus: string
  readonly evidence: string
}

/** Axis-aligned bounds of one re-read slice, in original-image pixels. */
export interface DetectorProbeDiagnosisLineRetryBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Nested diagnosis-line retry diagnostic record of one probed document. */
export interface DetectorProbeDiagnosisLineRetryReport {
  readonly schemaVersion: number
  readonly status: string
  readonly reason: string
  readonly selectedBlockId: string | null
  readonly firstPassText: string | null
  readonly firstPassOutcome: string | null
  readonly sourceGeometry: DetectorProbeDiagnosisLineRetrySourceGeometry | null
  readonly margin: number | null
  readonly variants: readonly DetectorProbeDiagnosisLineRetryVariantReport[]
  readonly disagreement: boolean
  readonly requestedCount: number
  readonly inferenceCount: number | null
  readonly skippedCount: number
  readonly startedAt: string
  readonly durationMs: number
}

/** One document record of the `detector-probe.json` contract. */
export interface DetectorProbeDocumentReport {
  readonly file: string
  readonly status: DetectorProbeDocumentStatus
  readonly reason: string | null
  readonly imageWidth: number | null
  readonly imageHeight: number | null
  readonly preprocessing: DetectorProbePreprocessingReport | null
  readonly workingRaster: DetectorProbeRasterSize | null
  readonly detectorInputShape: readonly number[] | null
  readonly detectorOutputShape: readonly number[] | null
  readonly detectorRegionCount: number | null
  readonly detectorRegionGeometrySha256: string | null
  readonly detectionDurationMs: number | null
  readonly recognitionDurationMs: number | null
  readonly totalDurationMs: number | null
  readonly models: readonly DetectorProbeModelReport[]
  readonly dictionary: DetectorProbeDictionaryReport | null
  readonly extractionResult: DetectorProbeExtractionResult | null
  readonly diagnosisRecoveryProbe: DetectorProbeDiagnosisRecoveryReport | null
  readonly diagnosisLineRetryProbe: DetectorProbeDiagnosisLineRetryReport | null
  readonly diagnosticsConfiguration: DetectorProbeDiagnosticsConfiguration | null
  readonly diagnosticsText: string | null
}

/** The complete `detector-probe.json` report. */
export interface DetectorProbeReport {
  readonly schemaVersion: number
  readonly experiment: string
  readonly status: DetectorProbeStatus
  readonly reason: string | null
  readonly message: string | null
  readonly provenanceStatus: DetectorProbeProvenance
  readonly configurationMatch: boolean
  readonly baselineCommit: string | null
  readonly probeCommit: string | null
  readonly probeVersion: string | null
  readonly configuration: typeof DETECTOR_PROBE_CONFIGURATION
  readonly notes: readonly string[]
  readonly documents: readonly DetectorProbeDocumentReport[]
}

/** Technical summary of a probe run, safe to print to stdout. */
export interface DetectorProbeSummary {
  readonly status: DetectorProbeStatus
  readonly reason: string | null
  readonly provenanceStatus: DetectorProbeProvenance
  readonly configurationMatch: boolean
  readonly documentCount: number
  readonly regionCount: number
  readonly reportPath: string
}

/** Error raised when the probe stage cannot complete. */
export declare class DetectorProbeError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Build the absolute URL of the probe page from the application base URL.
 *
 * Args:
 *   appUrl: Base URL of the deployed application.
 *
 * Returns:
 *   The absolute URL of the diagnostic probe page.
 */
export declare function probePageUrl(appUrl: string): string

/**
 * Normalize a commit identifier read from the page or the diagnostic report.
 *
 * Args:
 *   value: Raw commit identifier.
 *
 * Returns:
 *   The trimmed identifier, or `null` when it is not usable.
 */
export declare function normalizeCommit(value: unknown): string | null

/**
 * Compare the probe build identifier with the dump build identifier.
 *
 * Args:
 *   probeCommit: `APP_COMMIT` reported by the probe page.
 *   baselineCommit: Commit the ordinary dump read from its diagnostic report.
 *
 * Returns:
 *   `'match'`, `'mismatch'` or `'unknown'`.
 */
export declare function compareProvenance(
  probeCommit: unknown,
  baselineCommit: unknown,
): DetectorProbeProvenance

/**
 * Map the nested diagnosis recovery record of one document.
 *
 * Every field is copied explicitly and validated; an absent field maps to
 * `null`, while a present but malformed field maps to a fixed `invalid` record.
 *
 * Args:
 *   value: Recovery record produced by the probe worker.
 *
 * Returns:
 *   The validated nested record, `null` when absent, or a fixed `invalid`
 *   record when it cannot be read.
 */
export declare function mapDiagnosisRecoveryProbe(
  value: unknown,
): DetectorProbeDiagnosisRecoveryReport | null

/**
 * Map the nested diagnosis-line retry record of one document.
 *
 * Every field is copied explicitly and validated against the fixed structural
 * contract (schema version `2`, consistent status/reason/inference/interval/
 * evidence, positive geometry, plan-order variants and counts that match the
 * statuses). An absent field maps to `null`, while a present but malformed
 * field maps to a fixed `invalid` record.
 *
 * Args:
 *   value: Retry record produced by the probe worker.
 *
 * Returns:
 *   The validated nested record, `null` when absent, or a fixed `invalid`
 *   record when it cannot be read.
 */
export declare function mapDiagnosisLineRetryProbe(
  value: unknown,
): DetectorProbeDiagnosisLineRetryReport | null

/** Options of {@link runDetectorProbe}. */
export interface RunDetectorProbeOptions {
  /** Base URL of the deployed application. */
  readonly appUrl: string

  /** Ordered upload plan, shared with the ordinary dump. */
  readonly plan: readonly DetectorProbePlanEntry[]

  /** Engine run directory the report is written into. */
  readonly engineDir: string

  /** Path of the diagnostic report of the ordinary dump, when available. */
  readonly diagnosticsPath?: string

  /** Navigation and selector timeout in milliseconds. */
  readonly timeoutMs?: number

  /** Recognition timeout in milliseconds. */
  readonly processingTimeoutMs?: number

  /** Engine initialization timeout in milliseconds. */
  readonly engineInitTimeoutMs?: number

  /** Chromium launcher; defaults to `playwright-core`. */
  readonly chromium?: { launch(options: { headless: boolean }): Promise<unknown> }
}

/**
 * Write a technical error report without running the experiment.
 *
 * Args:
 *   engineDir: Engine run directory the report is written into.
 *   reason: Stable machine-readable reason.
 *
 * Returns:
 *   The absolute path of the written report.
 */
export declare function writeDetectorProbeErrorReport(engineDir: string, reason: string): string

/**
 * Run the diagnostic detector probe and write `engineDir/detector-probe.json`.
 *
 * The stage always writes its report and never throws for an experiment
 * failure; a failure is returned as a summary whose `status` is `error`.
 *
 * Args:
 *   options: Probe configuration.
 *
 * Returns:
 *   A technical summary of the report.
 */
export declare function runDetectorProbe(
  options: RunDetectorProbeOptions,
): Promise<DetectorProbeSummary>
