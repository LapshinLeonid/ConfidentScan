// Diagnostic detector-probe stage of the OCR recognition-result dump.
//
// The regular dump drives the deployed production build through the real user
// interface and writes the recognised values and the diagnostic report of every
// engine. This stage complements the dump of the PaddleOCR engine with a second
// measurement: it opens the unlisted diagnostic detector-probe page from the
// same tooling bundle the ordinary dump used, in a fresh browser context, hands
// it the same document paths the dump uploaded, and stores the control
// diagnostic run as `detector-probe.json` next to the other private artifacts of
// the engine run. Running both scenarios against one tooling bundle guarantees
// they execute one version of the tooling code from one checkout.
//
// The probe performs a single control PaddleOCR pass with the standard Medical
// Parser detector sizing (a ×1.5 upscale capped at 1920 px) and runs the ordinary
// structural and field pipeline over the recognized document; the ordinary dump
// artifacts of the same run are the baseline, so no second baseline inference is
// performed. The detector pass is a control measurement of the shipped
// configuration, not an alternative profile, and it is not linked to the
// baseline by block identifier: its full structural and field results are stored
// on their own.
//
// The stage never influences the ordinary dump: it runs after the recognition
// report has been written, it always writes its own report (even when the
// experiment could not run at all) and it never changes the exit code of the
// dump. Its JSON carries recognised text, so it is only ever written into the
// engine run directory the caller prepared; only a technical status and the
// document and region counts are printed to stdout.
//
// Provenance: the page reports the build-time `APP_COMMIT` of the tooling bundle
// and the ordinary dump read the commit the same bundle published in its
// diagnostic report. The two are compared so the probe result can never be
// presented as comparable when they disagree or when either side is missing.
// The checkout of this script is deliberately never used as a stand-in for the
// build the experiment ran against.
//
// Configuration: the probe requests the same layout mode and preprocessing mode
// the ordinary dump walks. Both are read back from the standard text report of
// the control pass so a run that silently fell back to another layout mode or
// disabled preprocessing is reported as a configuration mismatch instead of
// being presented as comparable.

// The readiness predicate is serialized and evaluated inside the page, where
// `window` is a global that this Node module does not otherwise see.
/* global window */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  DEFAULT_PROCESSING_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
} from '../ocr-regression/browser.mjs'
import { parseDiagnosticsBuildId } from './dump.mjs'

/** Version of the `detector-probe.json` schema produced by this stage. */
export const DETECTOR_PROBE_SCHEMA_VERSION = 1

/** Stable identifier of the experiment the report describes. */
export const DETECTOR_PROBE_EXPERIMENT = 'paddle-detector-upscale'

/** File name of the probe report inside the engine run directory. */
export const DETECTOR_PROBE_REPORT_NAME = 'detector-probe.json'

/** Path of the diagnostic probe page relative to the application base URL. */
export const DETECTOR_PROBE_PAGE_PATH = 'scripts/ocr-dump/detector-probe.html'

/**
 * Identifier of the file input the probe page exposes to Playwright.
 *
 * Mirrors `DETECTOR_PROBE_FILE_INPUT_ID` of `detector-probe-entry.ts`; the
 * constant is repeated here because this stage is a plain Node module and
 * cannot import the TypeScript page entry.
 */
export const DETECTOR_PROBE_FILE_INPUT_ID = 'detector-probe-files'

/**
 * Readiness marker of the probe page.
 *
 * Mirrors `DETECTOR_PROBE_READY_MARKER` of `detector-probe-entry.ts`. The
 * marker is what separates a real probe page from the SPA fallback: a
 * deployment that does not contain the probe answers the probe URL with the
 * application shell, which never sets the marker.
 */
export const DETECTOR_PROBE_READY_MARKER = 'detector-probe-ready'

/** Result marker of a successful probe run. */
export const DETECTOR_PROBE_RESULT_MARKER = 'detector-probe-result'

/**
 * Fixed configuration the diagnostic detector probe runs with.
 *
 * The values mirror the ones the isolated diagnostic worker and its engine
 * configuration use; the constant is repeated here because this stage is a
 * plain Node module and cannot import the TypeScript worker. `recognizer` is
 * `'unchanged'` because the probe only changes the detector input sizing and
 * keeps the production recognizer.
 */
export const DETECTOR_PROBE_CONFIGURATION = Object.freeze({
  preprocessingEnabled: true,
  layoutMode: 'tesseract',
  detectorInputSizeOptions: Object.freeze({
    upscaleFactor: 1.5,
    limitSideLength: 1920,
    sizeMultiple: 32,
  }),
  recognizer: 'unchanged',
})

/** Version of the nested diagnosis recovery diagnostic record. */
export const DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION = 1

/**
 * Fixed distance policy of the diagnostic recovery.
 *
 * Mirrors `ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY` of the Medical Parser
 * extractor; the constant is repeated here because this stage is a plain Node
 * module and cannot import the TypeScript source. A dedicated test asserts the
 * two stay equal.
 */
export const DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY = Object.freeze({
  metric: 'levenshtein',
  scope: 'adjacent-token-pair',
  minStemLength: 6,
  maxWordBudget: 2,
  totalBudget: 3,
})

/** Statuses the nested diagnosis recovery record may carry. */
export const DETECTOR_PROBE_RECOVERY_STATUSES = Object.freeze([
  'not-applicable',
  'no-candidate',
  'blocked',
  'ambiguous',
  'candidate-only',
  'error',
])

/** Reasons the nested diagnosis recovery record may carry. */
export const DETECTOR_PROBE_RECOVERY_REASONS = Object.freeze([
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
])

/** Strict analyzer outcomes the nested record may carry. */
export const DETECTOR_PROBE_RECOVERY_STRICT_OUTCOMES = Object.freeze([
  'extracted',
  'missing-section',
  'no-term',
  'negated',
  'ambiguous',
  'error',
])

/** Code-evidence values the nested record may carry. */
export const DETECTOR_PROBE_RECOVERY_CODE_EVIDENCE = Object.freeze([
  'observed-i48',
  'normalizable-i48',
  'other-complete-code',
  'unresolved',
])

/** Stable status of a nested recovery record that failed validation. */
export const DETECTOR_PROBE_RECOVERY_INVALID_STATUS = 'invalid'

/** Stable reason of a nested recovery record that failed validation. */
export const DETECTOR_PROBE_RECOVERY_INVALID_REASON = 'invalid-recovery-record'

/**
 * Version of the nested diagnosis-line retry diagnostic record.
 *
 * The nested record is the only part of `detector-probe.json` that moved to
 * version 2 (the recognizer-inference counter, the `refused` variant status and
 * the explicit original-image coordinate space). The outer report schema and
 * the T38 recovery record keep their version, and an archived v1 dump is never
 * re-read with the new semantics.
 */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION = 2

/** Stable reason reported when the document inspector did not run. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON = 'inspection-not-invoked'

/** Statuses the nested diagnosis-line retry record may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STATUSES = Object.freeze([
  'not-applicable',
  'skipped',
  'completed',
  'error',
])

/** Reasons the nested diagnosis-line retry record may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_REASONS = Object.freeze([
  'strict-value-present',
  'missing-diagnosis-section',
  'multiple-diagnosis-sections',
  'empty-diagnosis-section',
  'untitled-diagnosis-section',
  'missing-provenance',
  'recovery-not-candidate-only',
  'recovery-not-no-term',
  'recovery-match-count',
  'no-source-block',
  'multiple-source-blocks',
  'ambiguous-source-line',
  'missing-line-binding',
  'no-runnable-variant',
  'completed',
  'error',
  'inspection-not-invoked',
])

/** Identifiers the three retry variants may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_IDS = Object.freeze([
  'full-line',
  'diagnosis-body',
  'code-prefix',
])

/** Statuses a retry variant may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_STATUSES = Object.freeze([
  'recognized',
  'failed',
  'refused',
  'skipped',
  'duplicate',
])

/** Reasons a retry variant may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_REASONS = Object.freeze([
  'recognized',
  'crop-failed',
  'crop-refused',
  'missing-alignment',
  'separator-absent',
  'separator-ambiguous',
  'insufficient-tokens',
  'duplicate-interval',
])

/** Evidence-completeness values a retry variant may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_EVIDENCE = Object.freeze([
  'complete',
  'partial',
  'none',
])

/** Observed-code statuses a retry variant may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_CODE_STATUSES = Object.freeze([
  'observed-i48',
  'normalizable-i48',
  'other-complete-code',
  'unresolved',
  'absent',
])

/**
 * Observed-code statuses that carry a complete, recognized code.
 *
 * A `complete` evidence label requires one of these statuses together with a
 * non-null `observedCode`; the structural check never re-runs a medical matcher.
 */
const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_COMPLETE_CODE_STATUSES = Object.freeze([
  'observed-i48',
  'normalizable-i48',
])

/**
 * Reasons a `skipped` retry variant may carry.
 *
 * The split variants are skipped when the separator or the first-pass alignment
 * is unusable; a recognized, refused, failed or duplicated reason would
 * contradict the status.
 */
const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SKIPPED_REASONS = Object.freeze([
  'missing-alignment',
  'separator-absent',
  'separator-ambiguous',
  'insufficient-tokens',
])

/** Strict analyzer outcomes a retry record may carry. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STRICT_OUTCOMES = Object.freeze([
  'extracted',
  'missing-section',
  'no-term',
  'negated',
  'ambiguous',
  'error',
])

/** Stable status of a nested retry record that failed validation. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS = 'invalid'

/** Stable reason of a nested retry record that failed validation. */
export const DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_REASON = 'invalid-retry-record'

/**
 * Stable, non-medical notes that document the semantics of the report.
 */
const DETECTOR_PROBE_NOTES = Object.freeze([
  'The probe runs a single control PaddleOCR pass with the standard Medical Parser detector sizing (a ×1.5 upscale capped at 1920 px); the ordinary dump artifacts of the same run are the baseline, so no second baseline inference is performed.',
  'detectorInputShape/detectorOutputShape are the tensor shapes the detector stage actually observed, not a computed expectation; detectionDurationMs/recognitionDurationMs/totalDurationMs are diagnostic measurements of an engine that also hashes the model assets and are not absolute production latencies.',
  'diagnosticsText is the standard text diagnostic report of the production structural and field pipeline and is the only field that may carry medical values; the detector shapes, durations and model identities are PHI-free.',
])

/**
 * The single diagnostic pass the probe runs.
 *
 * The report keeps the historical `detector-probe.json` contract: the same
 * experiment identifier, the same detector sizing and the same notes.
 */
const DETECTOR_PROBE_DESCRIPTOR = Object.freeze({
  experiment: DETECTOR_PROBE_EXPERIMENT,
  reportName: DETECTOR_PROBE_REPORT_NAME,
  configuration: DETECTOR_PROBE_CONFIGURATION,
  notes: DETECTOR_PROBE_NOTES,
})

/**
 * Error raised when the probe stage cannot complete.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains recognised text.
 */
export class DetectorProbeError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'DetectorProbeError'
    this.code = code
  }
}

/**
 * Build the absolute URL of the probe page from a base URL.
 *
 * The page is resolved relative to the base URL so it always stays on the same
 * origin as the tooling bundle (or the application, when no bundle is used) and
 * honours a base served under a sub-path.
 *
 * Args:
 *   appUrl: Base URL the probe page is served from.
 *
 * Returns:
 *   The absolute URL of the diagnostic probe page.
 */
export function probePageUrl(appUrl) {
  const base = appUrl.endsWith('/') ? appUrl : `${appUrl}/`
  return new URL(DETECTOR_PROBE_PAGE_PATH, base).href
}

/**
 * Normalize a commit identifier read from the page or the diagnostic report.
 *
 * The development fallback of the page is `unknown`; a missing, empty or
 * `unknown` value is treated as unavailable rather than as a real identifier.
 *
 * Args:
 *   value: Raw commit identifier.
 *
 * Returns:
 *   The trimmed identifier, or `null` when it is not usable.
 */
export function normalizeCommit(value) {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'unknown') {
    return null
  }
  return trimmed
}

/**
 * Compare the probe build identifier with the dump build identifier.
 *
 * Args:
 *   probeCommit: `APP_COMMIT` reported by the probe page.
 *   baselineCommit: Commit the ordinary dump read from its diagnostic report.
 *
 * Returns:
 *   `'match'` when both identifiers are present and equal, `'mismatch'` when
 *   both are present and differ, and `'unknown'` when either side is missing.
 */
export function compareProvenance(probeCommit, baselineCommit) {
  const probe = normalizeCommit(probeCommit)
  const baseline = normalizeCommit(baselineCommit)
  if (probe === null || baseline === null) {
    return 'unknown'
  }
  return probe === baseline ? 'match' : 'mismatch'
}

/**
 * Read the build identifier the ordinary dump published in its report.
 *
 * Args:
 *   diagnosticsPath: Path of the diagnostic report of the engine run, or
 *     `undefined` when the dump did not produce one.
 *
 * Returns:
 *   The normalized commit identifier, or `null` when it is not available.
 */
function readBaselineCommit(diagnosticsPath) {
  if (typeof diagnosticsPath !== 'string' || diagnosticsPath === '') {
    return null
  }
  try {
    return normalizeCommit(parseDiagnosticsBuildId(readFileSync(diagnosticsPath, 'utf8')))
  } catch {
    return null
  }
}

/**
 * Compare the configuration the probe reported with the requested one.
 *
 * Every completed document of the probe carries the configuration its standard
 * text report stated. The comparison requires each completed document to state
 * the requested preprocessing and layout mode, so a run that silently fell back
 * to another mode is reported as a mismatch instead of being presented as a
 * clean success. Documents that failed are ignored because their configuration
 * is not observable.
 *
 * Args:
 *   documents: Mapped document records of the report.
 *   descriptor: Description of the diagnostic pass the report belongs to.
 *
 * Returns:
 *   `{ match, reason }` where `reason` is a stable mismatch reason, or `null`
 *   when the configuration matched or no document was completed.
 */
function assessConfiguration(documents, descriptor) {
  const completed = documents.filter((document) => document.status === 'completed')
  if (completed.length === 0) {
    return { match: true, reason: null }
  }
  for (const document of completed) {
    const observed = document.diagnosticsConfiguration
    if (observed === null) {
      return { match: false, reason: 'configuration_unverified' }
    }
    if (observed.preprocessingEnabled !== descriptor.configuration.preprocessingEnabled) {
      return { match: false, reason: 'configuration_mismatch' }
    }
    if (observed.layoutMode !== descriptor.configuration.layoutMode) {
      return { match: false, reason: 'configuration_mismatch' }
    }
  }
  return { match: true, reason: null }
}

/**
 * Load the Chromium launcher from Playwright.
 *
 * Returns:
 *   The Playwright Chromium launcher.
 *
 * Raises:
 *   DetectorProbeError: When Playwright is not installed.
 */
async function loadChromium() {
  try {
    const playwright = await import('playwright-core')
    return playwright.chromium
  } catch {
    throw new DetectorProbeError(
      'browser_unavailable',
      'Playwright could not be loaded; the dependencies or the browser binaries are missing',
    )
  }
}

/**
 * Reject a promise when it does not settle within a timeout.
 *
 * Args:
 *   promise: Promise to bound.
 *   timeoutMs: Finite time limit in milliseconds.
 *   code: Stable reason carried by the raised {@link DetectorProbeError}.
 *   message: Human-readable explanation.
 *
 * Returns:
 *   The value of the promise.
 *
 * Raises:
 *   DetectorProbeError: When the promise does not settle within the limit.
 */
function withTimeout(promise, timeoutMs, code, message) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise
  }
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DetectorProbeError(code, message)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Open the probe page and fail when it is unreachable.
 *
 * Args:
 *   page: Playwright page.
 *   url: Absolute URL of the probe page.
 *   timeoutMs: Navigation timeout in milliseconds.
 *
 * Raises:
 *   DetectorProbeError: When navigation fails or the server answers with an
 *   error.
 */
async function navigateProbePage(page, url, timeoutMs) {
  let response
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch {
    throw new DetectorProbeError(
      'probe_page_unreachable',
      `the probe page did not open at '${url}'`,
    )
  }
  if (typeof response?.status === 'function' && response.status() >= 400) {
    throw new DetectorProbeError(
      'probe_page_unreachable',
      `the probe page answered status ${response.status()} at '${url}'`,
    )
  }
}

/**
 * Wait for the probe page to report readiness.
 *
 * A deployment without the probe entrypoint answers the probe URL with the SPA
 * fallback, which never sets the marker, so a timeout here is reported as an
 * unavailable probe page instead of being mistaken for a probe run.
 *
 * Args:
 *   page: Playwright page.
 *   timeoutMs: Readiness timeout in milliseconds.
 *
 * Raises:
 *   DetectorProbeError: When the marker does not appear in time.
 */
async function waitForProbeReady(page, timeoutMs) {
  try {
    await page.waitForFunction(
      (expected) =>
        window.__DETECTOR_PROBE_READY__ === true && window.__DETECTOR_PROBE_MARKER__ === expected,
      DETECTOR_PROBE_READY_MARKER,
      { timeout: timeoutMs },
    )
  } catch {
    throw new DetectorProbeError(
      'probe_page_unavailable',
      'the probe page did not report readiness; the deployment may not contain the probe entrypoint',
    )
  }
}

/**
 * Hand the document paths to the probe page's file input.
 *
 * The paths are the absolute paths of the original photographs on the server,
 * so the browser reads the files locally; no image ever leaves the host and no
 * image is passed to any agent.
 *
 * Args:
 *   page: Playwright page.
 *   paths: Absolute paths of the original uploads, in plan order.
 *   timeoutMs: Timeout in milliseconds.
 *
 * Raises:
 *   DetectorProbeError: When the input does not accept the files.
 */
async function setProbeFiles(page, paths, timeoutMs) {
  try {
    await page.setInputFiles(`#${DETECTOR_PROBE_FILE_INPUT_ID}`, paths, { timeout: timeoutMs })
  } catch {
    throw new DetectorProbeError(
      'probe_upload_failed',
      'the probe page did not accept the document paths',
    )
  }
}

/**
 * Run the diagnostic probe in the page and return its result.
 *
 * Args:
 *   page: Playwright page.
 *   timeoutMs: Finite limit for the whole probe run in milliseconds.
 *
 * Returns:
 *   The result object the page's `runDetectorProbe` resolved to.
 *
 * Raises:
 *   DetectorProbeError: When the page does not expose the runner, the runner
 *     fails or the run does not finish within the limit.
 */
async function evaluateProbe(page, timeoutMs) {
  const run = page.evaluate(async () => {
    if (typeof window.runDetectorProbe !== 'function') {
      throw new Error('The probe page did not expose its runner')
    }
    return await window.runDetectorProbe()
  })
  try {
    return await withTimeout(
      run,
      timeoutMs,
      'probe_timeout',
      'the probe did not finish within the configured limit',
    )
  } catch (error) {
    if (error instanceof DetectorProbeError) {
      throw error
    }
    throw new DetectorProbeError(
      'probe_failed',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** Return a finite number, or `null` when the value is not one. */
function toNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Copy a tensor shape, or `null` when the value is not a numeric array. */
function toShape(value) {
  if (!Array.isArray(value)) {
    return null
  }
  if (!value.every((dimension) => typeof dimension === 'number')) {
    return null
  }
  return value
}

/** Copy a raster size, or `null` when the value is not a usable size. */
function mapRaster(value) {
  if (value === null || typeof value !== 'object') {
    return null
  }
  const width = toNumberOrNull(value.width)
  const height = toNumberOrNull(value.height)
  if (width === null || height === null) {
    return null
  }
  return { width, height }
}

/** Map the preprocessing summary of one document onto the report contract. */
function mapPreprocessing(value) {
  if (value === null || typeof value !== 'object') {
    return null
  }
  return {
    applied: value.applied === true,
    steps: Array.isArray(value.steps) ? value.steps.map(String) : [],
    scale: toNumberOrNull(value.scale),
    sourceRaster: mapRaster(value.sourceRaster),
    analysisRaster: mapRaster(value.analysisRaster),
    outputRaster: mapRaster(value.outputRaster),
  }
}

/** Map the identity of one model onto the report contract. */
function mapModel(model) {
  return {
    role: typeof model.role === 'string' ? model.role : 'unknown',
    id: typeof model.id === 'string' ? model.id : '',
    sha256: typeof model.sha256 === 'string' ? model.sha256 : null,
    byteLength: toNumberOrNull(model.byteLength),
  }
}

/** Map the recognition dictionary identity onto the report contract. */
function mapDictionary(dictionary) {
  if (dictionary === null || typeof dictionary !== 'object') {
    return null
  }
  return {
    size: toNumberOrNull(dictionary.size) ?? 0,
    useSpaceChar: dictionary.useSpaceChar === true,
    sha256: typeof dictionary.sha256 === 'string' ? dictionary.sha256 : null,
  }
}

/** Map the extraction result of one document onto the report contract. */
function mapExtractionResult(value) {
  if (value === null || typeof value !== 'object') {
    return null
  }
  return {
    fullName: typeof value.fullName === 'string' ? value.fullName : null,
    medicalHistory: typeof value.medicalHistory === 'string' ? value.medicalHistory : null,
    inpatientDays: toNumberOrNull(value.inpatientDays),
    atrialFibrillationType:
      typeof value.atrialFibrillationType === 'string' ? value.atrialFibrillationType : null,
  }
}

/** Return a finite non-negative integer, or `null` when the value is not one. */
function toNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/** Copy a pair of strings, or `null` when the value is not one. */
function toStringPair(value) {
  if (!Array.isArray(value) || value.length !== 2) {
    return null
  }
  if (typeof value[0] !== 'string' || typeof value[1] !== 'string') {
    return null
  }
  return [value[0], value[1]]
}

/** Copy a pair of non-negative integers, or `null` when the value is not one. */
function toIntegerPair(value) {
  if (!Array.isArray(value) || value.length !== 2) {
    return null
  }
  const first = toNonNegativeInteger(value[0])
  const second = toNonNegativeInteger(value[1])
  if (first === null || second === null) {
    return null
  }
  return [first, second]
}

/** Copy one recovery match, or `null` when the value is not a valid match. */
function mapRecoveryMatch(value) {
  if (value === null || typeof value !== 'object') {
    return null
  }
  const tokens = toStringPair(value.tokens)
  const stems = toStringPair(value.stems)
  const distances = toIntegerPair(value.distances)
  const clauseIndex = toNonNegativeInteger(value.clauseIndex)
  if (tokens === null || stems === null || distances === null || clauseIndex === null) {
    return null
  }
  return { tokens, stems, distances, clauseIndex }
}

/**
 * Build the record that marks an unreadable recovery payload as invalid.
 *
 * A worker payload that does not satisfy the nested contract is never
 * serialized verbatim; it is replaced by this fixed, text-free record so a
 * malformed or hostile payload can neither smuggle arbitrary content nor be
 * presented as a confirmed `no-candidate` result.
 */
function invalidRecoveryProbe() {
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION,
    distancePolicy: DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY,
    status: DETECTOR_PROBE_RECOVERY_INVALID_STATUS,
    reason: DETECTOR_PROBE_RECOVERY_INVALID_REASON,
    strictOutcome: null,
    candidate: null,
    matches: [],
    codeEvidence: null,
  }
}

/**
 * Map the nested diagnosis recovery record of one document.
 *
 * Every field is copied explicitly and validated: the status and reason must be
 * known, the strict outcome and code evidence must be known or absent, the
 * candidate must be a string or absent and every match must carry two string
 * pairs and finite non-negative integer distances and clause index. An absent
 * field maps to `null` (recovery not available), while a present but malformed
 * field maps to a fixed `invalid` record, so an unreadable recovery is never
 * confused with a legitimate `no-candidate` result.
 *
 * Args:
 *   value: Recovery record produced by the probe worker.
 *
 * Returns:
 *   The validated nested record, `null` when the field is absent, or a fixed
 *   `invalid` record when it cannot be read.
 */
export function mapDiagnosisRecoveryProbe(value) {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'object') {
    return invalidRecoveryProbe()
  }
  const matches = Array.isArray(value.matches) ? value.matches.map(mapRecoveryMatch) : null
  const statusValid = DETECTOR_PROBE_RECOVERY_STATUSES.includes(value.status)
  const reasonValid = DETECTOR_PROBE_RECOVERY_REASONS.includes(value.reason)
  const strictOutcomeValid =
    value.strictOutcome === null ||
    DETECTOR_PROBE_RECOVERY_STRICT_OUTCOMES.includes(value.strictOutcome)
  const candidateValid = value.candidate === null || typeof value.candidate === 'string'
  const codeEvidenceValid =
    value.codeEvidence === null ||
    DETECTOR_PROBE_RECOVERY_CODE_EVIDENCE.includes(value.codeEvidence)
  const schemaValid = value.schemaVersion === DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION
  if (
    !statusValid ||
    !reasonValid ||
    !strictOutcomeValid ||
    !candidateValid ||
    !codeEvidenceValid ||
    !schemaValid ||
    matches === null ||
    matches.includes(null)
  ) {
    return invalidRecoveryProbe()
  }
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION,
    distancePolicy: DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY,
    status: value.status,
    reason: value.reason,
    strictOutcome: value.strictOutcome,
    candidate: value.candidate,
    matches,
    codeEvidence: value.codeEvidence,
  }
}

/** Whether a value is a finite number. */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Whether a value is `null` or a string. */
function isStringOrNull(value) {
  return value === null || typeof value === 'string'
}

/** Whether a value is a fraction inside the closed `[0, 1]` interval. */
function isUnitFraction(value) {
  return isFiniteNumber(value) && value >= 0 && value <= 1
}

/** Whether a value is a finite, strictly positive number. */
function isPositiveNumber(value) {
  return isFiniteNumber(value) && value > 0
}

/** Whether a value is a well-formed axis-aligned rectangle, or absent. */
function isValidBounds(value) {
  if (value === null) {
    return true
  }
  if (typeof value !== 'object') {
    return false
  }
  return (
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isPositiveNumber(value.width) &&
    isPositiveNumber(value.height)
  )
}

/** Whether a value is a well-formed oriented geometry, or absent. */
function isValidRotation(value) {
  if (value === null) {
    return true
  }
  if (typeof value !== 'object') {
    return false
  }
  return (
    isFiniteNumber(value.angle) &&
    isPositiveNumber(value.length) &&
    isPositiveNumber(value.thickness)
  )
}

/** Whether a value is a well-formed first-pass source geometry, or absent. */
function isValidSourceGeometry(value) {
  if (value === null) {
    return true
  }
  if (typeof value !== 'object') {
    return false
  }
  if (value.coordinateSpace !== 'original-image') {
    return false
  }
  if (
    !isFiniteNumber(value.x) ||
    !isFiniteNumber(value.y) ||
    !isPositiveNumber(value.width) ||
    !isPositiveNumber(value.height)
  ) {
    return false
  }
  if (typeof value.rotated !== 'boolean') {
    return false
  }
  // The rotation flag and the oriented extent must agree: a rotated line
  // carries a valid rotation, an axis-aligned one carries none.
  if (value.rotated) {
    return value.rotation !== null && isValidRotation(value.rotation)
  }
  return value.rotation === null
}

/**
 * Validate one retry variant against the fixed contract.
 *
 * Every enum is checked against its fixed set, the status, reason, inference
 * flag, interval, geometry and evidence must not contradict each other, and
 * every numeric field must be a finite number (slice bounds inside `[0, 1]`
 * with `start < end`, positive sizes, non-negative raster sizes). The check is
 * a structural invariant of the DTO; it never re-runs a medical matcher.
 *
 * Args:
 *   value: Candidate variant produced by the probe worker.
 *
 * Returns:
 *   Whether the variant satisfies the contract.
 */
function isValidRetryVariant(value) {
  if (value === null || typeof value !== 'object') {
    return false
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_IDS.includes(value.id)) {
    return false
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_STATUSES.includes(value.status)) {
    return false
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_REASONS.includes(value.reason)) {
    return false
  }
  if (value.coordinateSpace !== 'original-image') {
    return false
  }
  if (typeof value.inferenceAttempted !== 'boolean') {
    return false
  }
  // The status and the reason must describe the same outcome.
  if (value.status === 'recognized' && value.reason !== 'recognized') {
    return false
  }
  if (value.status === 'failed' && value.reason !== 'crop-failed') {
    return false
  }
  if (value.status === 'refused' && value.reason !== 'crop-refused') {
    return false
  }
  if (value.status === 'duplicate' && value.reason !== 'duplicate-interval') {
    return false
  }
  if (
    value.status === 'skipped' &&
    !DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SKIPPED_REASONS.includes(value.reason)
  ) {
    return false
  }
  // Only a recognized or failed variant may have spent an inference; a
  // refusal, a skip and a duplicate never spend one, and a recognized variant
  // always spent exactly one.
  if (
    value.status !== 'recognized' &&
    value.status !== 'failed' &&
    value.inferenceAttempted === true
  ) {
    return false
  }
  if (value.status === 'recognized' && value.inferenceAttempted !== true) {
    return false
  }
  // An unplanned skip carries no interval; every other variant carries a valid
  // `0 <= start < end <= 1` interval, and the control `full-line` is `[0, 1]`.
  if (value.status === 'skipped') {
    if (value.start !== null || value.end !== null) {
      return false
    }
  } else if (
    !isUnitFraction(value.start) ||
    !isUnitFraction(value.end) ||
    !(value.start < value.end)
  ) {
    return false
  }
  if (value.id === 'full-line' && (value.start !== 0 || value.end !== 1)) {
    return false
  }
  if (toNonNegativeInteger(value.inputWidth) === null) {
    return false
  }
  if (toNonNegativeInteger(value.inputHeight) === null) {
    return false
  }
  if (!isValidBounds(value.bounds)) {
    return false
  }
  if (!isValidRotation(value.rotation)) {
    return false
  }
  if (!isStringOrNull(value.rawText)) {
    return false
  }
  if (!isStringOrNull(value.strictDiagnosticValue)) {
    return false
  }
  if (!isStringOrNull(value.observedCode)) {
    return false
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_CODE_STATUSES.includes(value.observedCodeStatus)) {
    return false
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_EVIDENCE.includes(value.evidence)) {
    return false
  }
  // A recognized variant carries non-empty raw text and the real input
  // dimensions of the slice it read; a refusal, a failure before the recognizer
  // and a skip carry no raw text.
  if (value.status === 'recognized') {
    if (typeof value.rawText !== 'string' || value.rawText.length === 0) {
      return false
    }
    if (value.inputWidth <= 0 || value.inputHeight <= 0) {
      return false
    }
  }
  if (
    (value.status === 'refused' || value.status === 'failed' || value.status === 'skipped') &&
    value.rawText !== null
  ) {
    return false
  }
  // The `code-prefix` variant never carries a strict diagnostic value.
  if (value.id === 'code-prefix' && value.strictDiagnosticValue !== null) {
    return false
  }
  // The observed-code status and the code itself must agree.
  if (
    (value.observedCodeStatus === 'absent' || value.observedCodeStatus === 'unresolved') &&
    value.observedCode !== null
  ) {
    return false
  }
  // A status that carries a complete code must show the string; `absent` and
  // `unresolved` both report no full code, so their `observedCode` stays null.
  if (
    value.observedCodeStatus !== 'absent' &&
    value.observedCodeStatus !== 'unresolved' &&
    typeof value.observedCode !== 'string'
  ) {
    return false
  }
  // The evidence label must be consistent with the positive observations: a
  // `complete` label needs its own strict value and a full observed code, a
  // `none` label carries neither, and a `partial` label carries at least one.
  if (value.evidence === 'complete') {
    if (
      value.strictDiagnosticValue === null ||
      value.observedCode === null ||
      !DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_COMPLETE_CODE_STATUSES.includes(value.observedCodeStatus)
    ) {
      return false
    }
  } else if (value.evidence === 'none') {
    if (value.strictDiagnosticValue !== null || value.observedCodeStatus !== 'absent') {
      return false
    }
  } else if (value.strictDiagnosticValue === null && value.observedCodeStatus === 'absent') {
    return false
  }
  return true
}

/** Copy one validated retry variant, dropping every unknown field. */
function mapRetryVariant(value) {
  return {
    id: value.id,
    status: value.status,
    reason: value.reason,
    coordinateSpace: value.coordinateSpace,
    inferenceAttempted: value.inferenceAttempted,
    start: value.start,
    end: value.end,
    inputWidth: value.inputWidth,
    inputHeight: value.inputHeight,
    bounds:
      value.bounds === null
        ? null
        : {
            x: value.bounds.x,
            y: value.bounds.y,
            width: value.bounds.width,
            height: value.bounds.height,
          },
    rotation:
      value.rotation === null
        ? null
        : {
            angle: value.rotation.angle,
            length: value.rotation.length,
            thickness: value.rotation.thickness,
          },
    rawText: value.rawText,
    strictDiagnosticValue: value.strictDiagnosticValue,
    observedCode: value.observedCode,
    observedCodeStatus: value.observedCodeStatus,
    evidence: value.evidence,
  }
}

/** Copy the first-pass source geometry, dropping every unknown field. */
function mapSourceGeometry(value) {
  if (value === null) {
    return null
  }
  return {
    coordinateSpace: value.coordinateSpace,
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
    rotated: value.rotated,
    rotation:
      value.rotation === null
        ? null
        : {
            angle: value.rotation.angle,
            length: value.rotation.length,
            thickness: value.rotation.thickness,
          },
  }
}

/**
 * Build the record that marks an unreadable retry payload as invalid.
 *
 * A worker payload that does not satisfy the nested contract is never
 * serialized verbatim; it is replaced by this fixed, text-free record so a
 * malformed or hostile payload can neither smuggle arbitrary content nor be
 * presented as a legitimate result.
 */
function invalidRetryProbe() {
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
    status: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS,
    reason: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_REASON,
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
    startedAt: '',
    durationMs: 0,
  }
}

/**
 * Map the nested diagnosis-line retry record of one document.
 *
 * Every field is copied explicitly and validated against the fixed structural
 * contract: the schema version must be the nested `2`, the status and the
 * reason must be known and consistent with each other, the strict outcome must
 * be known or absent, the source geometry and the variant geometry must be
 * well-formed (finite coordinates, positive sizes, a rotation flag that agrees
 * with its oriented extent), the three fixed variants must be present in plan
 * order in a completed record, the status, reason, inference flag, interval and
 * evidence must not contradict each other and the counts must match the
 * statuses. The check is a structural invariant of the DTO and never re-runs a
 * medical matcher. An absent field maps to `null` (the experiment is not
 * available), while a present but malformed field maps to a fixed `invalid`
 * record, so an unreadable experiment is never confused with a legitimate
 * result and never fails the base report.
 *
 * Args:
 *   value: Retry record produced by the probe worker.
 *
 * Returns:
 *   The validated nested record, `null` when the field is absent, or a fixed
 *   `invalid` record when it cannot be read.
 */
export function mapDiagnosisLineRetryProbe(value) {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'object') {
    return invalidRetryProbe()
  }
  if (value.schemaVersion !== DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION) {
    return invalidRetryProbe()
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STATUSES.includes(value.status)) {
    return invalidRetryProbe()
  }
  if (!DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_REASONS.includes(value.reason)) {
    return invalidRetryProbe()
  }
  if (!isStringOrNull(value.selectedBlockId)) {
    return invalidRetryProbe()
  }
  if (!isStringOrNull(value.firstPassText)) {
    return invalidRetryProbe()
  }
  if (!(
    value.firstPassOutcome === null ||
    DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_STRICT_OUTCOMES.includes(value.firstPassOutcome)
  )) {
    return invalidRetryProbe()
  }
  if (!isValidSourceGeometry(value.sourceGeometry)) {
    return invalidRetryProbe()
  }
  if (!(value.margin === null || isFiniteNumber(value.margin))) {
    return invalidRetryProbe()
  }
  if (!Array.isArray(value.variants) || value.variants.length > 3) {
    return invalidRetryProbe()
  }
  if (!value.variants.every(isValidRetryVariant)) {
    return invalidRetryProbe()
  }
  // The variants carry the fixed plan order `full-line`, `diagnosis-body`,
  // `code-prefix`: each identifier appears at most once and the present ones
  // are a prefix of that fixed order, so a reordered or duplicated plan is
  // refused instead of being silently accepted.
  if (
    !value.variants.every(
      (variant, index) => variant.id === DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_IDS[index],
    )
  ) {
    return invalidRetryProbe()
  }
  if (typeof value.disagreement !== 'boolean') {
    return invalidRetryProbe()
  }
  const requestedCount = toNonNegativeInteger(value.requestedCount)
  const inferenceCount =
    value.inferenceCount === null ? null : toNonNegativeInteger(value.inferenceCount)
  const skippedCount = toNonNegativeInteger(value.skippedCount)
  if (requestedCount === null || skippedCount === null) {
    return invalidRetryProbe()
  }
  if (value.inferenceCount !== null && inferenceCount === null) {
    return invalidRetryProbe()
  }
  if (typeof value.startedAt !== 'string') {
    return invalidRetryProbe()
  }
  if (!isFiniteNumber(value.durationMs) || value.durationMs < 0) {
    return invalidRetryProbe()
  }
  // Counts must not contradict the statuses. `requestedCount` is exactly the
  // number of variants that were actually sent to the reader (recognized,
  // failed or refused), `skippedCount` is exactly the number of skipped or
  // deduplicated variants, and `inferenceCount` is the number of variants the
  // reader marked as an attempted inference — which need not equal the number
  // of requests, because a refusal, a skip or a duplicate spends none. A
  // completed record carries the full three-variant plan; a terminal record
  // carries no variant, no request and no skip, its inference count is `0` for
  // an ordinary non-applicability and may be `null` for an error that leaves
  // the fact unknown.
  const requestedVariants = value.variants.filter(
    (variant) =>
      variant.status === 'recognized' ||
      variant.status === 'failed' ||
      variant.status === 'refused',
  ).length
  if (requestedCount !== requestedVariants) {
    return invalidRetryProbe()
  }
  const skippedVariants = value.variants.filter(
    (variant) => variant.status === 'skipped' || variant.status === 'duplicate',
  ).length
  if (skippedCount !== skippedVariants) {
    return invalidRetryProbe()
  }
  const inferenceAttempts = value.variants.filter(
    (variant) => variant.inferenceAttempted === true,
  ).length
  if (inferenceCount !== null && inferenceCount > requestedCount) {
    return invalidRetryProbe()
  }
  if (value.status === 'completed') {
    if (
      inferenceCount === null ||
      inferenceCount !== inferenceAttempts ||
      value.variants.length !== DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_VARIANT_IDS.length ||
      value.selectedBlockId === null
    ) {
      return invalidRetryProbe()
    }
  } else {
    if (requestedCount !== 0 || value.variants.length !== 0 || skippedCount !== 0) {
      return invalidRetryProbe()
    }
    if (value.status === 'error') {
      if (inferenceCount !== null && inferenceCount !== 0) {
        return invalidRetryProbe()
      }
    } else if (inferenceCount !== 0) {
      return invalidRetryProbe()
    }
  }
  return {
    schemaVersion: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
    status: value.status,
    reason: value.reason,
    selectedBlockId: value.selectedBlockId,
    firstPassText: value.firstPassText,
    firstPassOutcome: value.firstPassOutcome,
    sourceGeometry: mapSourceGeometry(value.sourceGeometry),
    margin: value.margin,
    variants: value.variants.map(mapRetryVariant),
    disagreement: value.disagreement,
    requestedCount,
    inferenceCount,
    skippedCount,
    startedAt: value.startedAt,
    durationMs: value.durationMs,
  }
}

/** Map the configuration the standard report stated onto the contract. */
function mapDiagnosticsConfiguration(value) {
  if (value === null || typeof value !== 'object') {
    return null
  }
  return {
    preprocessingEnabled:
      typeof value.preprocessingEnabled === 'boolean' ? value.preprocessingEnabled : null,
    layoutMode: typeof value.layoutMode === 'string' ? value.layoutMode : null,
  }
}

/**
 * Map one probed document onto the report contract.
 *
 * Args:
 *   document: Document result produced by the probe worker.
 *   file: File name of the document as written in the dump plan.
 *
 * Returns:
 *   The document as described by the `detector-probe.json` contract.
 */
function mapDocument(document, file) {
  const status = document.status === 'completed' ? 'completed' : 'error'
  const models = Array.isArray(document.models) ? document.models.map(mapModel) : []
  return {
    file,
    status,
    reason: status === 'completed' ? null : (document.reason ?? 'probe_failed'),
    imageWidth: toNumberOrNull(document.imageWidth),
    imageHeight: toNumberOrNull(document.imageHeight),
    preprocessing: mapPreprocessing(document.preprocessing),
    workingRaster: mapRaster(document.workingRaster),
    detectorInputShape: toShape(document.detectorInputShape),
    detectorOutputShape: toShape(document.detectorOutputShape),
    detectorRegionCount: toNumberOrNull(document.detectorRegionCount),
    // Only the known technical fields are copied; arbitrary worker payloads are
    // never serialized. The digest is the PHI-free geometry identity of the
    // detection the pass actually ran.
    detectorRegionGeometrySha256:
      typeof document.detectorRegionGeometrySha256 === 'string'
        ? document.detectorRegionGeometrySha256
        : null,
    detectionDurationMs: toNumberOrNull(document.detectionDurationMs),
    recognitionDurationMs: toNumberOrNull(document.recognitionDurationMs),
    totalDurationMs: toNumberOrNull(document.totalDurationMs),
    models,
    dictionary: mapDictionary(document.dictionary),
    extractionResult: mapExtractionResult(document.extractionResult),
    diagnosisRecoveryProbe: mapDiagnosisRecoveryProbe(document.diagnosisRecoveryProbe),
    diagnosisLineRetryProbe: mapDiagnosisLineRetryProbe(document.diagnosisLineRetryProbe),
    diagnosticsConfiguration: mapDiagnosticsConfiguration(document.diagnosticsConfiguration),
    diagnosticsText: typeof document.diagnosticsText === 'string' ? document.diagnosticsText : null,
  }
}

/** Build a report with a terminal status and no documents. */
function terminalReport({ descriptor, status, reason, message, baselineCommit }) {
  return {
    schemaVersion: DETECTOR_PROBE_SCHEMA_VERSION,
    experiment: descriptor.experiment,
    status,
    reason,
    message,
    provenanceStatus: 'unknown',
    configurationMatch: false,
    baselineCommit: normalizeCommit(baselineCommit),
    probeCommit: null,
    probeVersion: null,
    configuration: descriptor.configuration,
    notes: descriptor.notes,
    documents: [],
  }
}

/**
 * Build the report from the page result.
 *
 * Args:
 *   result: Result object returned by the probe page.
 *   files: File names of the plan, in order.
 *   baselineCommit: Commit the ordinary dump read from its diagnostic report.
 *   descriptor: Description of the diagnostic pass the report belongs to.
 *
 * Returns:
 *   The complete `detector-probe.json` report.
 *
 * Raises:
 *   DetectorProbeError: When the result does not carry the expected marker.
 */
function buildReportFromResult(result, files, baselineCommit, descriptor) {
  if (
    result === null ||
    typeof result !== 'object' ||
    result.marker !== DETECTOR_PROBE_RESULT_MARKER
  ) {
    throw new DetectorProbeError(
      'probe_result_invalid',
      'the probe page returned an unexpected result marker',
    )
  }

  const probeCommit = normalizeCommit(result.appCommit)
  const probeVersion = typeof result.appVersion === 'string' ? result.appVersion : null
  const provenanceStatus = compareProvenance(probeCommit, baselineCommit)
  const rawDocuments = Array.isArray(result.documents) ? result.documents : []
  const documents = rawDocuments.map((document, index) =>
    mapDocument(document, files[index] ?? document.name ?? ''),
  )
  const configuration = assessConfiguration(documents, descriptor)

  let status = 'completed'
  if (documents.some((document) => document.status === 'error')) {
    status = 'error'
  }

  let reason = null
  if (status === 'completed' && provenanceStatus !== 'match') {
    // A complete probe that cannot be attributed to the same build as the dump
    // must not be presented as comparable, so it is reported as partial with an
    // explicit provenance reason instead of a clean success.
    status = 'partial'
    reason = provenanceStatus === 'mismatch' ? 'provenance_mismatch' : 'provenance_unknown'
  } else if (status === 'completed' && !configuration.match) {
    // A complete probe that did not walk the requested configuration must not
    // be presented as comparable either; the mismatch is stated explicitly
    // instead of being masked.
    status = 'partial'
    reason = configuration.reason
  } else if (status !== 'completed') {
    reason = documents.find((document) => document.reason !== null)?.reason ?? 'probe_incomplete'
  }

  return {
    schemaVersion: DETECTOR_PROBE_SCHEMA_VERSION,
    experiment: descriptor.experiment,
    status,
    reason,
    message: null,
    provenanceStatus,
    configurationMatch: configuration.match,
    baselineCommit: normalizeCommit(baselineCommit),
    probeCommit,
    probeVersion,
    configuration: descriptor.configuration,
    notes: descriptor.notes,
    documents,
  }
}

/**
 * Drive the probe page on an already launched browser.
 *
 * Args:
 *   browser: Launched Playwright browser.
 *   options: Probe configuration.
 *
 * Returns:
 *   The complete `detector-probe.json` report.
 *
 * Raises:
 *   DetectorProbeError: On any failure of the probe stage.
 */
async function probeOnBrowser(browser, options) {
  const {
    probeBaseUrl,
    paths,
    files,
    baselineCommit,
    descriptor,
    timeoutMs,
    processingTimeoutMs,
    engineInitTimeoutMs,
  } = options
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const url = probePageUrl(probeBaseUrl)
    if (new URL(url).origin !== new URL(probeBaseUrl).origin) {
      throw new DetectorProbeError(
        'probe_origin_mismatch',
        'the probe page resolved to a different origin than the probe source',
      )
    }

    await navigateProbePage(page, url, timeoutMs)
    await waitForProbeReady(page, timeoutMs)
    await setProbeFiles(page, paths, timeoutMs)

    // The engine is loaded and every document is recognized inside the page, so
    // the whole probe is bounded by the engine initialization and processing
    // timeouts the dump already resolved rather than by an arbitrary value. A
    // long batch therefore only needs the ordinary dump timeouts raised; no
    // dedicated probe flag is required.
    const probeTimeoutMs = engineInitTimeoutMs + processingTimeoutMs
    const result = await evaluateProbe(page, probeTimeoutMs)
    return buildReportFromResult(result, files, baselineCommit, descriptor)
  } finally {
    try {
      await context.close()
    } catch {
      // The primary failure, if any, is reported by the caller; a failing close
      // must not mask it.
    }
  }
}

/** Write the report to disk as JSON. */
function writeProbeReport(reportPath, report) {
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
}

/** Summarize a report for the technical stdout line of the dump. */
function summarize(report, reportPath) {
  let regionCount = 0
  for (const document of report.documents) {
    if (typeof document.detectorRegionCount === 'number') {
      regionCount += document.detectorRegionCount
    }
  }
  return {
    status: report.status,
    reason: report.reason,
    provenanceStatus: report.provenanceStatus,
    configurationMatch: report.configurationMatch,
    documentCount: report.documents.length,
    regionCount,
    reportPath,
  }
}

/**
 * Write a technical error report without running the experiment.
 *
 * Used when the stage cannot even reach the point of writing its own report, so
 * a technical, text-free error JSON still lands next to the ordinary artifacts.
 *
 * Args:
 *   engineDir: Engine run directory the report is written into.
 *   reason: Stable machine-readable reason.
 *
 * Returns:
 *   The absolute path of the written report.
 */
export function writeDetectorProbeErrorReport(engineDir, reason) {
  const reportPath = join(engineDir, DETECTOR_PROBE_DESCRIPTOR.reportName)
  const report = terminalReport({
    descriptor: DETECTOR_PROBE_DESCRIPTOR,
    status: 'error',
    reason,
    message: null,
    baselineCommit: null,
  })
  writeProbeReport(reportPath, report)
  return reportPath
}

/**
 * Run the diagnostic detector probe and write `engineDir/detector-probe.json`.
 *
 * The stage always writes its report, including when the experiment does not
 * start or ends partially, and never throws for an experiment failure: a
 * failure is returned as a summary whose `status` is `error` and is also
 * recorded inside the JSON. The caller therefore never has to guard the
 * ordinary dump against a probe failure.
 *
 * Args:
 *   options: Probe configuration described by {@link RunDetectorProbeOptions}.
 *
 * Returns:
 *   A technical summary of the report, safe to print to stdout.
 */
export async function runDetectorProbe({
  appUrl,
  probeBaseUrl,
  plan,
  engineDir,
  diagnosticsPath,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  processingTimeoutMs = DEFAULT_PROCESSING_TIMEOUT_MS,
  engineInitTimeoutMs = DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  chromium,
}) {
  const descriptor = DETECTOR_PROBE_DESCRIPTOR
  // The probe page is served from the tooling bundle on a loopback origin when
  // the caller supplies one, so the detector probe and the ordinary dump run
  // against one version of the tooling code; otherwise the application URL is
  // used directly (tests and local development).
  const resolvedProbeBaseUrl = probeBaseUrl ?? appUrl
  const reportPath = join(engineDir, descriptor.reportName)
  const baselineCommit = readBaselineCommit(diagnosticsPath)
  const paths = plan.map((entry) => entry.path)
  const files = plan.map((entry) => entry.file)

  if (paths.length === 0) {
    const report = terminalReport({
      descriptor,
      status: 'skipped',
      reason: 'no_documents',
      message: null,
      baselineCommit,
    })
    writeProbeReport(reportPath, report)
    return summarize(report, reportPath)
  }

  let launcher
  try {
    launcher = chromium ?? (await loadChromium())
  } catch (error) {
    const report = terminalReport({
      descriptor,
      status: 'error',
      reason: error instanceof DetectorProbeError ? error.code : 'browser_unavailable',
      message: error instanceof Error ? error.message : String(error),
      baselineCommit,
    })
    writeProbeReport(reportPath, report)
    return summarize(report, reportPath)
  }

  let browser
  try {
    browser = await launcher.launch({ headless: true })
  } catch {
    const report = terminalReport({
      descriptor,
      status: 'error',
      reason: 'browser_launch_failed',
      message: 'Playwright could not launch the browser',
      baselineCommit,
    })
    writeProbeReport(reportPath, report)
    return summarize(report, reportPath)
  }

  let report
  try {
    report = await probeOnBrowser(browser, {
      probeBaseUrl: resolvedProbeBaseUrl,
      paths,
      files,
      baselineCommit,
      descriptor,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
    })
  } catch (error) {
    report = terminalReport({
      descriptor,
      status: 'error',
      reason: error instanceof DetectorProbeError ? error.code : 'probe_failed',
      message: error instanceof Error ? error.message : String(error),
      baselineCommit,
    })
  } finally {
    try {
      await browser.close()
    } catch {
      // The experiment outcome is already decided; a failing close must not
      // mask it.
    }
  }

  writeProbeReport(reportPath, report)
  return summarize(report, reportPath)
}
