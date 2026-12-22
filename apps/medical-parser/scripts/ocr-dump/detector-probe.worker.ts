/**
 * Isolated diagnostic worker behind the detector probe page.
 *
 * The worker is deliberately independent of the application worker protocol:
 * it never imports `ocr.worker.ts`, never touches the UI, the batch state or
 * any processing service, and it is only loaded by the unlisted diagnostic page
 * `apps/medical-parser/scripts/ocr-dump/detector-probe.html`. It drives a single
 * {@link PaddleOcrEngine} instance with the production PaddleOCR assets and the
 * standard Medical Parser detector configuration (the ×1.5 upscale capped at
 * 1920 px the shipped engine uses), and, for every upload, runs the ordinary
 * structural and field pipeline over the recognized document so the whole
 * downstream result of the control pass can be inspected. The probe is a
 * control diagnostic pass with the same parameters as production, not an
 * alternative profile.
 *
 * The worker keeps only derived, text-level diagnostics: the detector tensor
 * shapes actually observed by the pipeline, the region and stage durations, the
 * model and dictionary identities, the actual preprocessing and working-raster
 * dimensions, the standard text diagnostic report of the structural pipeline and
 * the assembled extraction result. It never stores the probability matrices, the
 * dictionary characters, any screenshot or the original blob, and the technical
 * pipeline facts stay PHI-free by construction. The medical values are only ever
 * carried by the ordinary, private text report and the extraction result, exactly
 * like the production diagnostics export.
 */

import {
  analyzeDocumentSections,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import {
  ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY,
  describeAtrialFibrillationRecoveryCandidate,
  type DiagnosisRecoveryProbeResult,
  type RecoveryCodeEvidence,
  type RecoveryMatch,
  type RecoveryReason,
  type RecoveryStatus,
} from '@/application/services/AtrialFibrillationExtractor.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { attachDocumentSections } from '@/application/services/DocumentStructureAnalyzer.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { DiagnosisExtractionOutcome } from '@/domain/diagnostics/DiagnosticReport.ts'
import type {
  PipelineDiagnosticsReport,
  PipelineModelIdentity,
} from '@/domain/diagnostics/index.ts'
import {
  toExtractionValues,
  type ExtractionResult,
  type ExtractionSnapshot,
  type ExtractionValues,
} from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/ImageSource.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'
import { createDiagnosisPrefixRetryStrategy } from '@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'
import { PaddleOcrEngine, PaddleOcrEngineError } from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import { MEDICAL_PREPROCESSING_PROFILE } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'
import { sha256Hex } from '@confidentscan/ocr-core'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'
import type { OCRPreprocessingDiagnostics, RasterDimensions } from '@confidentscan/image-processing'

import {
  DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
  runDiagnosisLineRetry,
  type DiagnosisLineRetryReason,
  type DiagnosisLineRetryRecord,
} from './diagnosis-line-retry.ts'

/**
 * Detector input sizing of the control diagnostic pass.
 *
 * The ×1.5 upscale capped at 1920 px is the standard Medical Parser detector
 * configuration, so the probe is a control diagnostic pass with the same
 * parameters as production, not an alternative profile. The probe keeps its own
 * frozen copy instead of reading the production constant, so the control pass
 * stays an independent measurement: the values are applied only to the
 * diagnostic engine the probe creates and never override the production
 * constants. `sizeMultiple` is pinned to the detector stride so the reported
 * configuration is the exact sizing the engine used. A dedicated test asserts
 * that this fixed contract equals
 * `MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS`, so the control pass keeps
 * measuring the very configuration the ordinary application ships.
 */
export const DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS = Object.freeze({
  upscaleFactor: 1.5,
  limitSideLength: 1920,
  sizeMultiple: 32,
})

/**
 * Layout mode the diagnostic pipeline reproduces.
 *
 * Both Paddle diagnostic sections request the `tesseract` layout mode and
 * report the geometric fallback as the effective mode, so the probe pins the
 * requested mode explicitly to walk the very same code path as the production
 * run instead of substituting the fallback.
 */
export const DETECTOR_PROBE_LAYOUT_MODE: LayoutMode = 'tesseract'

/** Identity of one ONNX model used by the diagnostic pass. */
export interface DetectorProbeModelIdentity {
  /** Role the model plays in the pipeline. */
  readonly role: 'detector' | 'recognizer'

  /** Local asset path or identifier of the model. */
  readonly id: string

  /** SHA-256 of the model bytes, or `null` when they were not available. */
  readonly sha256: string | null

  /** Size of the model in bytes, or `null` when it was not available. */
  readonly byteLength: number | null
}

/** Description of the recognition dictionary used by the diagnostic pass. */
export interface DetectorProbeDictionaryInfo {
  /** Number of characters read from the dictionary file. */
  readonly size: number

  /** Whether the model appends a trailing `use_space_char` space. */
  readonly useSpaceChar: boolean

  /** SHA-256 of the dictionary text, or `null` when it was not available. */
  readonly sha256: string | null
}

/** Pixel dimensions of one raster of the diagnostic pass. */
export interface DetectorProbeRasterSize {
  /** Raster width in pixels. */
  readonly width: number

  /** Raster height in pixels. */
  readonly height: number
}

/**
 * Actual preprocessing the diagnostic pass applied to a document.
 *
 * The values are read from the {@link OCRPreprocessingDiagnostics} the engine
 * attached to the recognized document, so the report describes the raster that
 * was really recognized instead of the raster that was requested.
 */
export interface DetectorProbePreprocessing {
  /** Whether any preprocessing step changed the raster. */
  readonly applied: boolean

  /** Human-readable list of the applied steps, in order. */
  readonly steps: readonly string[]

  /** Ratio between the recognized raster and the original upload. */
  readonly scale: number

  /** Dimensions of the decoded input raster, or `null` when unknown. */
  readonly sourceRaster: DetectorProbeRasterSize | null

  /** Dimensions of the raster the deskew stage ran on, or `null` when unknown. */
  readonly analysisRaster: DetectorProbeRasterSize | null

  /** Dimensions of the final raster handed to the engine, or `null` when unknown. */
  readonly outputRaster: DetectorProbeRasterSize | null
}

/**
 * Tensor-free facts read from the engine's pipeline diagnostics.
 *
 * The detector input and output shapes are the ones the engine actually fed to
 * and read from the detector (taken from the observed tensor statistics), the
 * durations are the observed stage wall-clock times and the model and
 * dictionary identities are copied from the report. The raw tensors, the region
 * geometry and the recognized text stay behind.
 */
export interface DetectorProbePipelineFacts {
  /** Shape of the detector input tensor, or `null` when it was not observed. */
  readonly detectorInputShape: readonly number[] | null

  /** Shape of the detector output tensor, or `null` when it was not observed. */
  readonly detectorOutputShape: readonly number[] | null

  /** Number of regions the detector discovered, or `null` when unknown. */
  readonly detectorRegionCount: number | null

  /** Wall-clock duration of the detection stage, or `null` when unknown. */
  readonly detectionDurationMs: number | null

  /** Wall-clock duration of the recognition stage, or `null` when unknown. */
  readonly recognitionDurationMs: number | null

  /** Identity of every model the pipeline used. */
  readonly models: readonly DetectorProbeModelIdentity[]

  /** Description of the recognition dictionary, or `null` when unavailable. */
  readonly dictionary: DetectorProbeDictionaryInfo | null
}

/**
 * Configuration the standard diagnostics reported for one document.
 *
 * Parsed back from the standard text report so the probe can confirm that the
 * requested layout mode and preprocessing mode are the ones the pipeline
 * actually walked. `null` means the report did not state a value.
 */
export interface DetectorProbeDiagnosticsConfiguration {
  /** Preprocessing mode the standard report stated, or `null` when absent. */
  readonly preprocessingEnabled: boolean | null

  /** Requested layout mode the standard report stated, or `null` when absent. */
  readonly layoutMode: string | null
}

/** Outcome of one probed document. */
export type DetectorProbeDocumentStatus = 'completed' | 'error'

/** Diagnostic result of one probed document. */
export interface DetectorProbeDocumentResult {
  /** Stable identifier of the document. */
  readonly id: string

  /** Original name of the uploaded file. */
  readonly name: string

  /** MIME type of the original file. */
  readonly mimeType: string

  /** Intrinsic width of the original image in pixels. */
  readonly imageWidth: number

  /** Intrinsic height of the original image in pixels. */
  readonly imageHeight: number

  /** Whether the recognition and the structural analysis completed. */
  readonly status: DetectorProbeDocumentStatus

  /** Stable reason of an `error` outcome, otherwise `null`. */
  readonly reason: string | null

  /** Actual preprocessing the pass applied, or `null` when unavailable. */
  readonly preprocessing: DetectorProbePreprocessing | null

  /** Dimensions of the final raster handed to the engine, or `null`. */
  readonly workingRaster: DetectorProbeRasterSize | null

  /** Observed detector input tensor shape, or `null` when not collected. */
  readonly detectorInputShape: readonly number[] | null

  /** Observed detector output tensor shape, or `null` when not collected. */
  readonly detectorOutputShape: readonly number[] | null

  /** Number of regions the detector discovered, or `null` when unknown. */
  readonly detectorRegionCount: number | null

  /** Wall-clock duration of the detection stage, or `null` when unknown. */
  readonly detectionDurationMs: number | null

  /** Wall-clock duration of the recognition stage, or `null` when unknown. */
  readonly recognitionDurationMs: number | null

  /**
   * SHA-256 of the ordered detector region geometry as UTF-8 JSON, or `null`
   * when the report is missing. It never carries text, an image hash or a
   * tensor value, and is not derived from the post-recognition blocks.
   */
  readonly detectorRegionGeometrySha256: string | null

  /**
   * Wall-clock duration of the whole diagnostic recognition in milliseconds.
   *
   * The value covers a diagnostic engine that also hashes the model assets, so
   * it is a diagnostic measurement and not an absolute production latency.
   */
  readonly totalDurationMs: number | null

  /** Identity of every model the pipeline used. */
  readonly models: readonly DetectorProbeModelIdentity[]

  /** Description of the recognition dictionary, or `null` when unavailable. */
  readonly dictionary: DetectorProbeDictionaryInfo | null

  /**
   * Flat extraction projection of the control pass, or `null` when unavailable.
   *
   * The worker runs the pipeline on the structured extraction result and only
   * projects it onto the historical scalar/null shape at this JSON boundary, so
   * the machine-readable report keeps its previous contract while the internal
   * document, the standard report and the recovery use the typed result.
   */
  readonly extractionResult: ExtractionValues | null

  /**
   * Nested diagnosis recovery diagnostic record, or `null` when the ordinary
   * pass did not complete so the recovery could not be attempted.
   *
   * The record is diagnostic-only: it never changes the extraction result and
   * never carries a confirmed medical value. A `candidate-only` result is an
   * OCR fragment of a dictionary term, not a diagnosis.
   */
  readonly diagnosisRecoveryProbe: DetectorProbeDiagnosisRecovery | null

  /**
   * Nested diagnosis-line retry diagnostic record, or `null` when the ordinary
   * pass did not complete so the experiment could not be attempted.
   *
   * The record is the T39.2 experiment run over the very sections and bindings
   * the ordinary pass produced. It is diagnostic-only: it never changes the
   * extraction result, the standard report or the T38 recovery record, and a
   * `candidate-only` variant is an OCR fragment of a dictionary term, not a
   * diagnosis.
   */
  readonly diagnosisLineRetryProbe: DetectorProbeDiagnosisLineRetry | null

  /** Configuration the standard diagnostics reported, or `null` when absent. */
  readonly diagnosticsConfiguration: DetectorProbeDiagnosticsConfiguration | null

  /**
   * Standard text diagnostic report of the structural pipeline, or `null`.
   *
   * The report is the familiar `[1]`–`[5]` report and is the only field that
   * may carry medical values. Its absence never counts as a success.
   */
  readonly diagnosticsText: string | null
}

/** An original upload handed from the page to the worker. */
export interface DetectorProbeImageInput {
  /** Stable identifier of the image. */
  readonly id: string

  /** Original name of the uploaded file. */
  readonly name: string

  /** MIME type of the original file. */
  readonly mimeType: string

  /** Intrinsic width of the original image in pixels. */
  readonly width: number

  /** Intrinsic height of the original image in pixels. */
  readonly height: number

  /** Original bytes of the uploaded file, never re-encoded. */
  readonly blob: Blob
}

/** Request the page sends to the worker to start a probe run. */
export interface DetectorProbeWorkerRequest {
  /** Discriminant of the request. */
  readonly type: 'run'

  /** Original uploads to probe, in selection order. */
  readonly images: readonly DetectorProbeImageInput[]
}

/** Response the worker sends back to the page. */
export type DetectorProbeWorkerResponse =
  | {
      /** Discriminant of a successful run. */
      readonly type: 'result'

      /** Per-document diagnostic results, in selection order. */
      readonly documents: readonly DetectorProbeDocumentResult[]
    }
  | {
      /** Discriminant of a failed run. */
      readonly type: 'error'

      /** Human-readable failure reason. */
      readonly message: string
    }

/** Minimal worker scope surface used by the diagnostic worker. */
interface DetectorProbeWorkerScope {
  /**
   * Args:
   *   type: Event name, always `message`.
   *   listener: Receives the request posted by the page.
   */
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<DetectorProbeWorkerRequest>) => void,
  ): void

  /**
   * Args:
   *   message: Response posted back to the page.
   */
  postMessage(message: DetectorProbeWorkerResponse): void
}

/** Monotonic clock used to time the diagnostic recognition. */
const now = (): number => performance.now()

/** Copy a raster size, or `null` when the value is not a usable size. */
function toRasterSize(value: RasterDimensions | null | undefined): DetectorProbeRasterSize | null {
  if (value === null || value === undefined) {
    return null
  }
  return { width: value.width, height: value.height }
}

/** Map the preprocessing diagnostics of a document onto the report contract. */
export function toPreprocessingSummary(
  preprocessing: OCRPreprocessingDiagnostics | null | undefined,
): DetectorProbePreprocessing | null {
  if (preprocessing === null || preprocessing === undefined) {
    return null
  }
  return {
    applied: preprocessing.applied,
    steps: [...preprocessing.steps],
    scale: preprocessing.scale,
    sourceRaster: toRasterSize(preprocessing.sourceRaster),
    analysisRaster: toRasterSize(preprocessing.analysisRaster),
    outputRaster: toRasterSize(preprocessing.outputRaster),
  }
}

/**
 * Turn one pipeline diagnostic report into its tensor-free facts.
 *
 * The detector input and output shapes are read from the observed tensor
 * statistics of the detection stage rather than recomputed, so a report can
 * never present an expected geometry as the one the engine actually used. Only
 * the shapes are copied out of the tensors; the samples, the region geometry,
 * the dictionary characters and the recognized text stay behind.
 *
 * Args:
 *   report: Per-recognition pipeline report produced by the engine.
 *
 * Returns:
 *   The tensor-free facts of the report.
 */
export function summarizeDetectorPipeline(
  report: PipelineDiagnosticsReport,
): DetectorProbePipelineFacts {
  const detection = report.stages.find((stage) => stage.stage === 'detection') ?? null
  const recognition = report.stages.find((stage) => stage.stage === 'recognition') ?? null
  const detectorInput = detection?.inputs[0] ?? null
  const detectorOutput = detection?.outputs[0] ?? null

  const models: DetectorProbeModelIdentity[] = report.models.map(
    (model: PipelineModelIdentity) => ({
      role: model.role,
      id: model.id,
      sha256: model.sha256,
      byteLength: model.byteLength,
    }),
  )

  const dictionary: DetectorProbeDictionaryInfo | null = report.dictionary
    ? {
        size: report.dictionary.size,
        useSpaceChar: report.dictionary.useSpaceChar,
        sha256: report.dictionary.sha256,
      }
    : null

  return {
    detectorInputShape: detectorInput === null ? null : [...detectorInput.shape],
    detectorOutputShape: detectorOutput === null ? null : [...detectorOutput.shape],
    detectorRegionCount: detection === null ? null : detection.regionCount,
    detectionDurationMs: detection === null ? null : detection.durationMs,
    recognitionDurationMs: recognition === null ? null : recognition.durationMs,
    models,
    dictionary,
  }
}

/**
 * Compute the lowercase hexadecimal SHA-256 of the ordered detector region
 * geometry of a report, or `null` when the report carries no detection stage.
 */
export async function detectorRegionGeometrySha256(
  report: PipelineDiagnosticsReport,
): Promise<string | null> {
  const detection = report.stages.find((stage) => stage.stage === 'detection') ?? null
  if (detection === null) {
    return null
  }
  // Only the ordered four-coordinate geometry is serialized: the digest never
  // touches text, an image hash or a tensor value.
  const encoded = new TextEncoder().encode(JSON.stringify(detection.regions))
  return await sha256Hex(encoded)
}

/**
 * Read the requested layout mode and preprocessing mode from a standard report.
 *
 * The standard text report states the preprocessing mode in its header and the
 * requested layout mode in the `[3] LAYOUT ANALYSIS` section. Parsing them back
 * lets the probe confirm that the pipeline actually walked the requested
 * configuration instead of silently falling back, so a comparison against the
 * ordinary dump is never presented as comparable when the configuration
 * disagrees.
 *
 * Args:
 *   text: Standard text diagnostic report produced by the pipeline.
 *
 * Returns:
 *   The stated configuration, with `null` for values the report does not carry.
 */
export function parseDiagnosticsConfiguration(text: string): DetectorProbeDiagnosticsConfiguration {
  let preprocessingEnabled: boolean | null = null
  let layoutMode: string | null = null
  for (const line of String(text).split(/\r\n?|\n/)) {
    const preprocessing = /^Preprocessing: (enabled|disabled)$/.exec(line)
    if (preprocessing !== null && preprocessing[1] !== undefined) {
      preprocessingEnabled = preprocessing[1] === 'enabled'
    }
    const mode = /^Mode: (.+)$/.exec(line)
    if (mode !== null && layoutMode === null && mode[1] !== undefined) {
      layoutMode = mode[1].trim()
    }
  }
  return { preprocessingEnabled, layoutMode }
}

/** Version of the nested diagnosis recovery diagnostic record. */
export const DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION = 1

/**
 * Stable reason reported when the diagnostic recovery raised an exception.
 *
 * The value is a fixed code rather than a message so an arbitrary exception
 * text — which could carry recognized OCR content — is never surfaced.
 */
export const DETECTOR_PROBE_RECOVERY_ERROR_REASON = 'recovery-error'

/** Status of the nested diagnosis recovery diagnostic record. */
export type DetectorProbeDiagnosisRecoveryStatus = RecoveryStatus | 'error'

/** Reason of the nested diagnosis recovery diagnostic record. */
export type DetectorProbeDiagnosisRecoveryReason = RecoveryReason | 'recovery-error'

/**
 * Every status the nested diagnosis recovery record may carry.
 *
 * The union mirrors {@link DetectorProbeDiagnosisRecoveryStatus}; the constant
 * is exported so the Node mapping stage can validate a worker payload against
 * the very same set instead of trusting it.
 */
export const DETECTOR_PROBE_RECOVERY_STATUSES: readonly DetectorProbeDiagnosisRecoveryStatus[] = [
  'not-applicable',
  'no-candidate',
  'blocked',
  'ambiguous',
  'candidate-only',
  'error',
]

/**
 * Every reason the nested diagnosis recovery record may carry.
 *
 * The union mirrors {@link DetectorProbeDiagnosisRecoveryReason}; the constant
 * is exported so the Node mapping stage can validate a worker payload against
 * the very same set instead of trusting it.
 */
export const DETECTOR_PROBE_RECOVERY_REASONS: readonly DetectorProbeDiagnosisRecoveryReason[] = [
  'missing-diagnosis-section',
  'multiple-diagnosis-sections',
  'empty-diagnosis-section',
  'untitled-diagnosis-section',
  'strict-outcome-not-no-term',
  'no-fuzzy-pair',
  'negated',
  'uncertain',
  'competing-spans',
  'candidate-formed',
  'recovery-error',
]

/** Diagnostic evidence for one fuzzily matched term pair of the recovery. */
export interface DetectorProbeDiagnosisRecoveryMatch {
  /** Normalized words of the clause that formed the pair. */
  readonly tokens: readonly [string, string]

  /** Dictionary stem pair the words were compared against. */
  readonly stems: readonly [string, string]

  /** Per-word edit distances of the matched pair. */
  readonly distances: readonly [number, number]

  /** Index of the clause the pair was found in. */
  readonly clauseIndex: number
}

/**
 * Nested diagnosis recovery diagnostic record of one probed document.
 *
 * The record carries the fixed schema version and the single distance policy
 * the recovery used, plus the {@link DiagnosisRecoveryProbeResult} fields
 * flattened out. It is additive: the ordinary extraction result and the
 * standard `[1]`–`[5]` text report are unchanged next to it. An `error` status
 * is a technical failure of the diagnostic recovery alone and never a
 * confirmed result.
 */
export interface DetectorProbeDiagnosisRecovery {
  /** Version of this nested diagnostic record. */
  readonly schemaVersion: number

  /** Fixed distance policy the recovery applied. */
  readonly distancePolicy: typeof ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY

  /** Outcome status of the diagnostic recovery. */
  readonly status: DetectorProbeDiagnosisRecoveryStatus

  /** Stable reason of the status. */
  readonly reason: DetectorProbeDiagnosisRecoveryReason

  /** Strict analyzer outcome the recovery observed, or `null` on a technical error. */
  readonly strictOutcome: DiagnosisExtractionOutcome | null

  /** Raw candidate fragment, or `null` when none was formed. */
  readonly candidate: string | null

  /** Diagnostic evidence of every matched term pair. */
  readonly matches: readonly DetectorProbeDiagnosisRecoveryMatch[]

  /** How far the leading code could be read, or `null` when not assessed. */
  readonly codeEvidence: RecoveryCodeEvidence | null
}

/** Copy the diagnostic evidence of one recovery match. */
function toRecoveryMatch(match: RecoveryMatch): DetectorProbeDiagnosisRecoveryMatch {
  return {
    tokens: [match.tokens[0], match.tokens[1]],
    stems: [match.stems[0], match.stems[1]],
    distances: [match.distances[0], match.distances[1]],
    clauseIndex: match.clauseIndex,
  }
}

/**
 * Keep a `candidate-only` recovery from contradicting a present strict value.
 *
 * The strict extraction may restore a leading code from the bounded prefix
 * evidence, so the document-level value can be non-null while the section-level
 * strict analyzer still reports `no-term`. Whenever the ordinary value is
 * present the recovery must never present a `candidate-only` fragment, so the
 * guarded result keeps the strict result and states that the strict outcome was
 * not `no-term`.
 *
 * Args:
 *   result: Recovery result produced from the analyzed sections.
 *   standardValue: Ordinary atrial fibrillation value of the document.
 *
 * Returns:
 *   The unchanged result, or a `not-applicable` result when a present standard
 *   value would otherwise be contradicted by a `candidate-only` fragment.
 */
export function guardRecoveryAgainstStrictValue(
  result: DiagnosisRecoveryProbeResult,
  standardValue: string | null,
): DiagnosisRecoveryProbeResult {
  if (standardValue === null || result.status !== 'candidate-only') {
    return result
  }
  return {
    status: 'not-applicable',
    reason: 'strict-outcome-not-no-term',
    strictOutcome: 'extracted',
    candidate: null,
    matches: [],
    codeEvidence: null,
  }
}

/** Build the nested recovery record with the stable technical error status. */
function recoveryErrorRecord(): DetectorProbeDiagnosisRecovery {
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION,
    distancePolicy: ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY,
    status: 'error',
    reason: DETECTOR_PROBE_RECOVERY_ERROR_REASON,
    strictOutcome: null,
    candidate: null,
    matches: [],
    codeEvidence: null,
  }
}

/**
 * Raw T38 recovery result together with the guarded nested record derived from
 * it.
 *
 * The raw result is kept because the T39.2 retry experiment reads the recovery
 * evidence — the matched pair and the strict outcome — directly. It is the
 * unguarded value the recovery produced, or `null` when the recovery itself
 * raised a technical error and no candidate could be described at all.
 */
export interface DiagnosisRecoveryProbeParts {
  /** Raw recovery result, or `null` on a technical recovery error. */
  readonly raw: DiagnosisRecoveryProbeResult | null

  /** Guarded nested diagnostic record stored next to the extraction result. */
  readonly record: DetectorProbeDiagnosisRecovery
}

/**
 * Run the diagnostic recovery over the analyzed sections and shape the result
 * into the nested diagnostic record.
 *
 * The recovery is diagnostic-only: it reads the same sections the ordinary
 * extraction used, performs no new OCR inference, crop or pass, and never
 * changes the ordinary result. A present ordinary value can never be
 * contradicted by a `candidate-only` fragment. A failing recovery is recorded
 * as a technical `error` status with a stable reason and never masks the
 * ordinary result.
 *
 * Args:
 *   sections: Sections produced by the document-structure analysis.
 *   standardValue: Ordinary atrial fibrillation value of the document.
 *
 * Returns:
 *   The raw recovery result and its guarded nested record.
 */
export function buildDiagnosisRecoveryProbeParts(
  sections: readonly DocumentSection[],
  standardValue: string | null,
): DiagnosisRecoveryProbeParts {
  let result: DiagnosisRecoveryProbeResult
  try {
    result = describeAtrialFibrillationRecoveryCandidate(sections)
  } catch {
    return { raw: null, record: recoveryErrorRecord() }
  }
  const guarded = guardRecoveryAgainstStrictValue(result, standardValue)
  return {
    raw: result,
    record: {
      schemaVersion: DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION,
      distancePolicy: ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY,
      status: guarded.status,
      reason: guarded.reason,
      strictOutcome: guarded.strictOutcome,
      candidate: guarded.candidate,
      matches: guarded.matches.map(toRecoveryMatch),
      codeEvidence: guarded.codeEvidence,
    },
  }
}

/**
 * Build the nested {@link DetectorProbeDiagnosisRecovery} record alone.
 *
 * Args:
 *   sections: Sections produced by the document-structure analysis.
 *   standardValue: Ordinary atrial fibrillation value of the document.
 *
 * Returns:
 *   The guarded nested diagnostic record.
 */
export function buildDiagnosisRecoveryProbe(
  sections: readonly DocumentSection[],
  standardValue: string | null,
): DetectorProbeDiagnosisRecovery {
  return buildDiagnosisRecoveryProbeParts(sections, standardValue).record
}

/** Version of the nested diagnosis-line retry diagnostic record. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION =
  DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION

/**
 * Stable reason reported when the document inspector did not run for a
 * completed document.
 *
 * The ordinary pass can complete while the diagnostic inspector never ran — a
 * deployment that does not call it, or an inspector that threw before it could
 * store a result. The experiment is then reported as an explicit `error` with
 * this reason instead of a silent absence, so a missing record is never
 * mistaken for a clean `not-applicable`.
 */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON = 'inspection-not-invoked'

/**
 * Reason of the nested diagnosis-line retry diagnostic record.
 *
 * The union mirrors {@link DiagnosisLineRetryReason} of the T39.2 experiment
 * and adds the integration-only reason for an inspector that never ran.
 */
export type DetectorProbeDiagnosisLineRetryReason =
  DiagnosisLineRetryReason | typeof DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON

/**
 * Nested diagnosis-line retry diagnostic record of one probed document.
 *
 * The record is the fixed-schema {@link DiagnosisLineRetryRecord} of the T39.2
 * experiment with the integration-only reason union. It is additive: the
 * ordinary extraction result, the standard `[1]`–`[5]` text report and the T38
 * recovery record are unchanged next to it.
 */
export type DetectorProbeDiagnosisLineRetry = Omit<DiagnosisLineRetryRecord, 'reason'> & {
  /** Stable reason of the outcome. */
  readonly reason: DetectorProbeDiagnosisLineRetryReason
}

/**
 * Build a retry record that carries no plan and no evidence.
 *
 * Used when the T39.2 experiment could not run at all for a completed document,
 * so the report states an explicit reason instead of an absent field.
 */
function unavailableRetryRecord(
  reason: DetectorProbeDiagnosisLineRetryReason,
): DetectorProbeDiagnosisLineRetry {
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
    status: 'error',
    reason,
    selectedBlockId: null,
    firstPassText: null,
    firstPassOutcome: null,
    sourceGeometry: null,
    margin: null,
    variants: [],
    disagreement: false,
    requestedCount: 0,
    inferenceCount: 0,
    skippedCount: 0,
    startedAt: new Date().toISOString(),
    durationMs: 0,
  }
}

/**
 * Refusal recovery fed to the T39.2 experiment when the T38 recovery itself
 * raised a technical error.
 *
 * The T38 recovery carries no candidate in that case, so the experiment must
 * refuse as well. The refusal is reported with a stable `no-candidate` shape so
 * the experiment never runs a crop on fabricated evidence.
 */
function recoveryRefusal(): DiagnosisRecoveryProbeResult {
  return {
    status: 'no-candidate',
    reason: 'no-fuzzy-pair',
    strictOutcome: 'error',
    candidate: null,
    matches: [],
    codeEvidence: null,
  }
}

/** Parts of the standard diagnostic report of one document. */
export interface DetectorProbeReportParts {
  /** Standard text diagnostic report, carrying the `[1]`–`[5]` sections. */
  readonly diagnosticsText: string

  /**
   * Flat extraction projection of the control pass.
   *
   * The typed structured result is used for the document and the diagnostics;
   * this record carries its explicit projection so the machine-readable report
   * keeps the historical scalar/null shape.
   */
  readonly extractionResult: ExtractionValues

  /**
   * Nested diagnosis recovery diagnostic record.
   *
   * Built from the very sections the ordinary extraction used and never
   * affecting {@link extractionResult} or {@link diagnosticsText}.
   */
  readonly diagnosisRecoveryProbe: DetectorProbeDiagnosisRecovery
}

/**
 * Pure structural, field and recovery result of one recognized document.
 *
 * The record is the shared, single source of the ordinary pipeline stages of
 * the control pass: the analyzed sections, the document those sections were
 * attached to, the assembled extraction result and the T38 recovery record. It
 * is computed once and reused both by {@link renderDetectorProbeReport} and by
 * the diagnostic document inspector, so the layout analysis, the field
 * extraction and the recovery are never duplicated.
 */
export interface DetectorProbeExtractionParts {
  /** Target sections the structural analysis produced. */
  readonly sections: readonly DocumentSection[]

  /** Document with the analyzed sections attached, ready for rendering. */
  readonly withSections: Document

  /** Structured extraction result of the control pass. */
  readonly extractionResult: ExtractionResult

  /** Detail snapshot of the very extraction that produced {@link extractionResult}. */
  readonly extractionSnapshot: ExtractionSnapshot

  /** Raw T38 recovery result, or `null` on a technical recovery error. */
  readonly recovery: DiagnosisRecoveryProbeResult | null

  /** Guarded T38 recovery diagnostic record. */
  readonly diagnosisRecoveryProbe: DetectorProbeDiagnosisRecovery
}

/**
 * Run the structural, field and recovery pipeline over a recognized document.
 *
 * The recognized OCR result is fed through the ordinary exported pipeline
 * helpers — the same ones the production batch uses — with the layout mode the
 * diagnostic run requested, and the guarded T38 recovery runs on the very
 * sections the extraction used. No second extraction is implemented here and
 * no OCR is run.
 *
 * Args:
 *   source: Original upload the OCR result was produced from.
 *   ocrDocument: Recognized OCR result of the control detector pass.
 *
 * Returns:
 *   The sections, the sectioned document, the extraction result and the
 *   recovery record of the control pass.
 */
export function buildDetectorProbeExtractionParts(
  source: ImageSource,
  ocrDocument: OCRDocument,
): DetectorProbeExtractionParts {
  const recognized: Document = {
    id: source.id,
    image: source,
    status: 'extracting',
    ocrDocument,
  }
  const layoutMode = DETECTOR_PROBE_LAYOUT_MODE
  const sections = analyzeDocumentSections(recognized, layoutMode)
  const withSections = attachDocumentSections(recognized, sections)
  const { result: extractionResult, snapshot: extractionSnapshot } = extractDocumentFields(
    withSections,
    sections,
    layoutMode,
  )
  // The recovery reads the very same sections and never feeds the extraction,
  // so the ordinary result stays the strict one and the diagnostic record is
  // additive next to it. A present strict value can never be contradicted by a
  // `candidate-only` fragment.
  const recovery = buildDiagnosisRecoveryProbeParts(
    sections,
    toExtractionValues(extractionResult).atrialFibrillationType,
  )
  return {
    sections,
    withSections,
    extractionResult,
    extractionSnapshot,
    recovery: recovery.raw,
    diagnosisRecoveryProbe: recovery.record,
  }
}

/**
 * Render the standard diagnostic report of already computed pipeline parts.
 *
 * The parts were produced by {@link buildDetectorProbeExtractionParts}, so the
 * layout, the extraction and the recovery are not recomputed. The report is
 * rendered with the standard text renderer so the raw, layout, section and
 * extraction stages stay available as the familiar `[1]`–`[5]` sections.
 *
 * Args:
 *   parts: Pipeline parts of one recognized document.
 *
 * Returns:
 *   The rendered standard report together with the extraction result.
 */
export function renderDetectorProbeReport(
  parts: DetectorProbeExtractionParts,
): DetectorProbeReportParts {
  const layoutMode = DETECTOR_PROBE_LAYOUT_MODE
  const completed: Document = {
    ...parts.withSections,
    status: 'completed',
    extractionResult: parts.extractionResult,
    extractionSnapshot: parts.extractionSnapshot,
  }
  const diagnostics = new DiagnosticsService()
  const report = diagnostics.buildReport({
    documents: [completed],
    results: [
      {
        documentId: completed.id,
        status: 'completed',
        extractionResult: parts.extractionResult,
        extractionSnapshot: parts.extractionSnapshot,
      },
    ],
    preprocessingEnabled: true,
    layoutMode,
  })
  return {
    diagnosticsText: diagnostics.toText(report),
    extractionResult: toExtractionValues(parts.extractionResult),
    diagnosisRecoveryProbe: parts.diagnosisRecoveryProbe,
  }
}

/**
 * Run the structural and field pipeline over a recognized document.
 *
 * The recognized OCR result is fed through the ordinary exported pipeline
 * helpers — the same ones the production batch uses — with the layout mode the
 * diagnostic run requested. The report is rendered with the standard text
 * renderer so the raw, layout, section and extraction stages stay available as
 * the familiar `[1]`–`[5]` sections, and the assembled extraction result is
 * returned next to the text so both the rendered report and the machine-readable
 * result of the control pass are available. No second extraction is
 * implemented here.
 *
 * Args:
 *   source: Original upload the OCR result was produced from.
 *   ocrDocument: Recognized OCR result of the control detector pass.
 *
 * Returns:
 *   The rendered standard report together with the extraction result.
 */
export function buildDetectorProbeReport(
  source: ImageSource,
  ocrDocument: OCRDocument,
): DetectorProbeReportParts {
  return renderDetectorProbeReport(buildDetectorProbeExtractionParts(source, ocrDocument))
}

/** Stable reason reported when the engine produced no pipeline report. */
const PIPELINE_REPORT_MISSING = 'pipeline_report_missing'

/** Outcome of one probe run: the per-document results, in selection order. */
export interface DetectorProbeRunResult {
  /** Per-document diagnostic results, in selection order. */
  readonly documents: readonly DetectorProbeDocumentResult[]
}

/**
 * Run the diagnostic pass over every upload and collect the probe result.
 *
 * A single Paddle engine is created for the whole run, initialized once and
 * released in a `finally` block. It uses the production asset paths, the default
 * preprocessing, the medical bottom-interface-band profile and the standard
 * Medical Parser detector input sizing, and captures one pipeline report per recognition,
 * reset before every recognition so a document is never attributed another
 * file's report. The probe keeps its own detector sizing, additional
 * recognition, provenance and diagnostic sinks; it only shares the one medical
 * preprocessing profile the ordinary worker configures, so the diagnostic pass
 * observes the very raster observation the production path uses. A failure of
 * one document is recorded on that document alone and does not discard the
 * completed result of another.
 *
 * Args:
 *   images: Original uploads to probe, in selection order.
 *
 * Returns:
 *   The per-document diagnostic results, in selection order.
 */
export async function runProbe(
  images: readonly DetectorProbeImageInput[],
): Promise<DetectorProbeRunResult> {
  let activeReport: PipelineDiagnosticsReport | null = null
  // Per-document state of the diagnostic inspector. Every value is reset before
  // each recognition so a document can never be attributed the pipeline parts or
  // the retry result of another file, even when a recognition throws.
  let currentSource: ImageSource | null = null
  let pendingParts: DetectorProbeExtractionParts | null = null
  let pendingRetry: DetectorProbeDiagnosisLineRetry | null = null

  const engine = new PaddleOcrEngine({
    detectorInputSizeOptions: DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS,
    preprocessingProfile: MEDICAL_PREPROCESSING_PROFILE,
    additionalRecognition: createDiagnosisPrefixRetryStrategy(),
    applicationVersion: APP_VERSION,
    applicationCommit: APP_COMMIT,
    pipelineDiagnostics: (report) => {
      activeReport = report
    },
    // The T39.1 inspector is wired only in this diagnostic worker: it observes
    // the finished document, reuses the ordinary pipeline parts and runs the
    // T39.2 retry experiment over the very sections and bindings the ordinary
    // pass produced. It never runs the detector, never replaces the recognized
    // text and never feeds the extraction result.
    inspectRecognizedDocument: async (context) => {
      const source = currentSource
      if (source === null) {
        return
      }
      const parts = buildDetectorProbeExtractionParts(source, context.document)
      pendingParts = parts
      pendingRetry = await runDiagnosisLineRetry(
        {
          sections: parts.sections,
          document: context.document,
          standardValue: toExtractionValues(parts.extractionResult).atrialFibrillationType,
          recovery: parts.recovery ?? recoveryRefusal(),
          bindings: context.blocks,
        },
        context.recognizeLineSlices,
      )
    },
  })

  const documents: DetectorProbeDocumentResult[] = []

  try {
    await engine.initialize()

    for (const image of images) {
      const source: ImageSource = {
        id: image.id,
        name: image.name,
        blob: image.blob,
        width: image.width,
        height: image.height,
        mimeType: image.mimeType,
      }

      // Reset the last report and the per-document inspector state so a
      // recognition can only ever be attributed the report, the pipeline parts
      // and the retry result it produced itself.
      activeReport = null
      currentSource = source
      pendingParts = null
      pendingRetry = null

      const startedAt = now()
      try {
        const ocrDocument = await engine.recognize(source, undefined, {
          preprocessingEnabled: true,
        })
        const totalDurationMs = now() - startedAt
        const facts = activeReport ? summarizeDetectorPipeline(activeReport) : null
        const detectorRegionGeometrySha256Value = activeReport
          ? await detectorRegionGeometrySha256(activeReport)
          : null
        // Reuse the pipeline parts the inspector already computed for this
        // document, so the layout analysis, the field extraction and the T38
        // recovery are not repeated. A deployment whose inspector never ran
        // falls back to computing them here.
        const parts =
          pendingParts !== null
            ? renderDetectorProbeReport(pendingParts)
            : buildDetectorProbeReport(source, ocrDocument)
        // A completed ordinary pass with an inspector that never stored a
        // result is reported as an explicit `error` instead of a silent
        // absence; a completed pass with an experiment error keeps the T39.2
        // error record.
        const retry =
          pendingRetry ??
          unavailableRetryRecord(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON)
        const preprocessing = toPreprocessingSummary(ocrDocument.preprocessing)
        documents.push({
          id: image.id,
          name: image.name,
          mimeType: image.mimeType,
          imageWidth: image.width,
          imageHeight: image.height,
          status: facts ? 'completed' : 'error',
          reason: facts ? null : PIPELINE_REPORT_MISSING,
          preprocessing,
          workingRaster: preprocessing?.outputRaster ?? null,
          detectorInputShape: facts?.detectorInputShape ?? null,
          detectorOutputShape: facts?.detectorOutputShape ?? null,
          detectorRegionCount: facts?.detectorRegionCount ?? null,
          detectionDurationMs: facts?.detectionDurationMs ?? null,
          recognitionDurationMs: facts?.recognitionDurationMs ?? null,
          detectorRegionGeometrySha256: detectorRegionGeometrySha256Value,
          totalDurationMs,
          models: facts?.models ?? [],
          dictionary: facts?.dictionary ?? null,
          extractionResult: parts.extractionResult,
          diagnosisRecoveryProbe: parts.diagnosisRecoveryProbe,
          diagnosisLineRetryProbe: retry,
          diagnosticsConfiguration: parseDiagnosticsConfiguration(parts.diagnosticsText),
          diagnosticsText: parts.diagnosticsText,
        })
      } catch (error) {
        const totalDurationMs = now() - startedAt
        const facts = activeReport ? summarizeDetectorPipeline(activeReport) : null
        const detectorRegionGeometrySha256Value = activeReport
          ? await detectorRegionGeometrySha256(activeReport)
          : null
        documents.push({
          id: image.id,
          name: image.name,
          mimeType: image.mimeType,
          imageWidth: image.width,
          imageHeight: image.height,
          status: 'error',
          reason: error instanceof PaddleOcrEngineError ? error.code : 'probe_failed',
          preprocessing: null,
          workingRaster: null,
          detectorInputShape: facts?.detectorInputShape ?? null,
          detectorOutputShape: facts?.detectorOutputShape ?? null,
          detectorRegionCount: facts?.detectorRegionCount ?? null,
          detectionDurationMs: facts?.detectionDurationMs ?? null,
          recognitionDurationMs: facts?.recognitionDurationMs ?? null,
          detectorRegionGeometrySha256: detectorRegionGeometrySha256Value,
          totalDurationMs,
          models: facts?.models ?? [],
          dictionary: facts?.dictionary ?? null,
          extractionResult: null,
          // The ordinary pass did not complete, so the recovery could not run
          // on its sections; the nested record is absent rather than faked.
          diagnosisRecoveryProbe: null,
          // The ordinary pass did not complete, so the retry experiment could
          // not run either; the record is absent rather than faked.
          diagnosisLineRetryProbe: null,
          diagnosticsConfiguration: null,
          diagnosticsText: null,
        })
      }
    }
  } finally {
    await engine.terminate()
  }

  return { documents }
}

// The module also runs as a plain ES module in a test environment, where no
// dedicated worker scope exists; the listener is only wired when the scope is
// present so the pure helpers above can be exercised without a worker.
const workerScope: DetectorProbeWorkerScope | null =
  typeof self === 'undefined' ? null : (self as unknown as DetectorProbeWorkerScope)

if (workerScope) {
  const scope = workerScope
  scope.addEventListener('message', (event) => {
    if (event.data.type !== 'run') {
      return
    }

    runProbe(event.data.images)
      .then(({ documents }) => {
        scope.postMessage({ type: 'result', documents })
      })
      .catch((error: unknown) => {
        scope.postMessage({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
      })
  })
}
