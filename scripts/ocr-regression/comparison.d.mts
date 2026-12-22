import type { ComparisonResult, HistoryMetrics } from './compare.mjs'
import type { RawMetricsSummary } from './rawMetrics.mjs'

/** File name of the comparative report inside a run directory. */
export declare const COMPARATIVE_REPORT_FILE_NAME: string

/** Raw performance figures collected by the browser stage. */
export interface RawPerformance {
  /** Engine initialization time in milliseconds, or `null`. */
  readonly initializationMs?: number | null

  /** Wall-clock duration of the whole batch, in milliseconds, or `null`. */
  readonly totalProcessingMs?: number | null

  /** Peak JavaScript heap usage in bytes, or `null`. */
  readonly peakMemoryBytes?: number | null

  /** Per-image processing durations in milliseconds. */
  readonly perImageDurations?: readonly number[]
}

/** Summarized per-image processing time. */
export interface PerImageSummary {
  /** Number of measured images. */
  readonly count: number

  /** Smallest measured duration. */
  readonly min: number

  /** Largest measured duration. */
  readonly max: number

  /** Mean measured duration. */
  readonly mean: number

  /** Median measured duration. */
  readonly median: number
}

/** Summarized performance figures of one engine. */
export interface PerformanceSummary {
  /** Engine initialization time in milliseconds, or `null`. */
  readonly initializationMs: number | null

  /** Wall-clock duration of the whole batch, in milliseconds, or `null`. */
  readonly totalProcessingMs: number | null

  /** Peak JavaScript heap usage in bytes, or `null`. */
  readonly peakMemoryBytes: number | null

  /** Per-image summary, or `null` when no duration was measured. */
  readonly perImageMs: PerImageSummary | null
}

/** Accuracy of one target field for one engine. */
export interface EngineFieldMetrics {
  /** Name of the target field. */
  readonly field: string

  /** Number of compared documents. */
  readonly compared: number

  /** Number of documents whose value matched. */
  readonly matched: number

  /** Number of documents whose value did not match. */
  readonly mismatched: number

  /** Fraction of matched documents, or `null` when nothing was compared. */
  readonly accuracy: number | null
}

/** Metrics of an engine that was exercised successfully. */
export interface EngineMetrics {
  readonly historyMetrics: HistoryMetrics

  /** Identifier of the engine. */
  readonly engineId: string

  /** Always `true` for a successful engine. */
  readonly available: true

  /** Always `null` for a successful engine. */
  readonly error: null

  /** Document outcome counts. */
  readonly documents: { readonly total: number; readonly passed: number; readonly failed: number }

  /** Per-field accuracy, in field order. */
  readonly fields: EngineFieldMetrics[]

  /** Summarized performance, or `null` when it was not measured. */
  readonly performance: PerformanceSummary | null

  /** Summarized raw-OCR aggregates, or `null` when they were not collected. */
  readonly rawMetrics: RawMetricsSummary | null
}

/** Metrics of an engine that could not be exercised. */
export interface UnavailableEngineMetrics {
  readonly historyMetrics: null

  /** Identifier of the engine. */
  readonly engineId: string

  /** Always `false`. */
  readonly available: false

  /** Failure that prevented the run. */
  readonly error: { readonly code: string; readonly message: string }

  /** Always `null`. */
  readonly documents: null

  /** Always `null`. */
  readonly fields: null

  /** Always `null`. */
  readonly performance: null

  /** Always `null`. */
  readonly rawMetrics: null
}

/** Per-engine metrics entry. */
export type EngineMetricsEntry = EngineMetrics | UnavailableEngineMetrics

/** Comparison of one target field across engines. */
export interface FieldComparison {
  /** Name of the target field. */
  readonly field: string

  /** Accuracy per engine identifier. */
  readonly byEngine: Record<string, number | null>

  /** Engines that lead on the field, or an empty list on a tie. */
  readonly leaders: string[]
}

/** Performance comparison across engines. */
export interface PerformanceComparison {
  /** Summarized performance per engine identifier. */
  readonly byEngine: Record<string, PerformanceSummary | null>

  /** Engine with the fastest initialization, or `null`. */
  readonly fastestInitialization: string | null

  /** Engine with the smallest mean per-image time, or `null`. */
  readonly fastestImage: string | null

  /** Engine with the lowest peak memory, or `null`. */
  readonly lowestMemory: string | null
}

/** Paths of the artifacts saved by a comparative run. */
export interface ComparativeArtifacts {
  /** Directory that isolates the artifacts of the run. */
  readonly runDirectory: string

  /** Path of the comparative report. */
  readonly comparativeReport: string

  /** Per-engine artifact descriptions. */
  readonly engines: Record<string, unknown>

  /** Path of the detailed report, or `null`. */
  readonly detailedReport?: string | null
}

/** Comparative report of a multi-engine run. */
export interface ComparativeReport {
  /** ISO timestamp of the moment the scenario started. */
  readonly startedAt: string

  /** ISO timestamp of the moment the report was assembled. */
  readonly finishedAt: string

  /** Build version or identifier of the application, or `null`. */
  readonly appVersion: string | null

  /** Per-engine metrics, in configured order. */
  readonly engines: EngineMetricsEntry[]

  /** Per-field comparison across engines. */
  readonly fieldComparison: FieldComparison[]

  /** Performance comparison across engines. */
  readonly performanceComparison: PerformanceComparison

  /** Human-readable conclusions. */
  readonly conclusions: string[]

  /** Human-readable recommendations. */
  readonly recommendations: string[]

  /** Paths of the artifacts saved by the run. */
  readonly artifacts: ComparativeArtifacts
}

/** Error raised when the comparative report cannot be built or written. */
export declare class ComparisonReportError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Summarize the raw performance figures collected by the browser stage.
 *
 * Args:
 *   performance: Raw figures, or `null` when performance was not measured.
 *
 * Returns:
 *   The summarized figures, or `null`.
 */
export declare function summarizePerformance(
  performance: RawPerformance | null | undefined,
): PerformanceSummary | null

/**
 * Build the metrics of a single engine from its comparison and performance.
 *
 * Args:
 *   options: Engine inputs.
 *
 * Returns:
 *   The per-engine metrics.
 */
export declare function buildEngineMetrics(options: {
  engineId: string
  comparison: ComparisonResult
  performance?: RawPerformance | PerformanceSummary | null
  rawMetrics?: RawMetricsSummary | null
}): EngineMetrics

/**
 * Build the metrics of an engine that could not be exercised.
 *
 * Args:
 *   options: Engine inputs.
 *
 * Returns:
 *   The per-engine metrics marked as unavailable.
 */
export declare function buildUnavailableEngineMetrics(options: {
  engineId: string
  error: { code?: string; message: string }
}): UnavailableEngineMetrics

/**
 * Build the comparative report from the per-engine metrics.
 *
 * Args:
 *   options: Report inputs.
 *
 * Returns:
 *   The JSON-serializable comparative report.
 */
export declare function buildComparativeReport(options: {
  startedAt: Date
  finishedAt: Date
  appVersion?: string | null
  engines: readonly EngineMetricsEntry[]
  artifacts: ComparativeArtifacts
}): ComparativeReport

/**
 * Serialize a comparative report as valid, human-readable JSON.
 *
 * Args:
 *   report: Report produced by `buildComparativeReport`.
 *
 * Returns:
 *   The pretty-printed JSON text, terminated by a newline.
 */
export declare function serializeComparativeReport(report: ComparativeReport): string

/**
 * Write the comparative report into the run directory.
 *
 * Args:
 *   path: Absolute path of the comparative report file.
 *   report: Report produced by `buildComparativeReport`.
 *
 * Returns:
 *   The path that was written.
 *
 * Raises:
 *   ComparisonReportError: When the file cannot be written.
 */
export declare function writeComparativeReport(path: string, report: ComparativeReport): string

/**
 * Format the comparative report as a short human-readable text.
 *
 * Args:
 *   report: Report produced by `buildComparativeReport`.
 *
 * Returns:
 *   The text report, terminated by a newline.
 */
export declare function formatComparativeTextReport(report: ComparativeReport): string
