import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY } from '@/application/services/AtrialFibrillationExtractor.ts'
import {
  DETECTOR_PROBE_EXPERIMENT,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_REASON,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON,
  DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY,
  DETECTOR_PROBE_RECOVERY_INVALID_REASON,
  DETECTOR_PROBE_RECOVERY_INVALID_STATUS,
  DETECTOR_PROBE_REPORT_NAME,
  mapDiagnosisLineRetryProbe,
  mapDiagnosisRecoveryProbe,
  runDetectorProbe,
  writeDetectorProbeErrorReport,
} from '../../scripts/ocr-dump/run-detector-probe.mjs'

const PLAN = [{ file: 'a.jpg', path: '/uploads/a.jpg' }]

/** One page document result; unmapped fields default to `null` in the report. */
const doc = (over: Record<string, unknown> = {}) => ({
  name: 'a.jpg',
  status: 'completed',
  diagnosticsConfiguration: { preprocessingEnabled: true, layoutMode: 'tesseract' },
  ...over,
})

const pageResult = (over: Record<string, unknown> = {}) => ({
  marker: 'detector-probe-result',
  appCommit: 'commit-fixture',
  documents: [doc()],
  ...over,
})

interface EvaluateCall {
  readonly argumentCount: number
}

/** Playwright-like stub that answers one probe result and records the call. */
function browser(value: unknown, calls: EvaluateCall[], hang = false) {
  return {
    launch: () =>
      Promise.resolve({
        newContext: () =>
          Promise.resolve({
            newPage: () =>
              Promise.resolve({
                goto: () => Promise.resolve({ status: () => 200 }),
                waitForFunction: () => Promise.resolve(),
                setInputFiles: () => Promise.resolve(),
                evaluate: async (fn: (...args: unknown[]) => unknown, ...rest: unknown[]) => {
                  calls.push({ argumentCount: rest.length })
                  if (hang) {
                    return await new Promise(() => {})
                  }
                  ;(globalThis as { window?: unknown }).window = {
                    runDetectorProbe: () => Promise.resolve(value),
                  }
                  return await fn(...rest)
                },
              }),
            close: () => Promise.resolve(),
          }),
        close: () => Promise.resolve(),
      }),
  }
}

const engineDir = (): string => mkdtempSync(join(tmpdir(), 'detector-probe-'))

const diagnostics = (dir: string, commit = 'commit-fixture', name = 'diagnostics.txt'): string => {
  const path = join(dir, name)
  writeFileSync(path, `diagnostics report\nCommit: ${commit}\n`)
  return path
}

const read = (dir: string, name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>

/** Run the probe against the stub, returning the summary and recorded calls. */
async function probe(
  dir: string,
  value: unknown,
  over: Record<string, unknown> = {},
  hang = false,
) {
  const calls: EvaluateCall[] = []
  const summary = await runDetectorProbe({
    appUrl: 'https://app.test',
    plan: PLAN,
    engineDir: dir,
    diagnosticsPath: diagnostics(dir),
    chromium: browser(value, calls, hang),
    ...over,
  })
  return { summary, calls }
}

describe('runDetectorProbe control pass', () => {
  it('keeps the argument-less call and the control report', async () => {
    const dir = engineDir()
    const digest = 'a'.repeat(64)
    const { summary, calls } = await probe(
      dir,
      pageResult({ documents: [doc({ detectorRegionGeometrySha256: digest })] }),
    )

    expect(calls).toEqual([{ argumentCount: 0 }])
    expect(summary.status).toBe('completed')
    expect(summary.reportPath).toBe(join(dir, DETECTOR_PROBE_REPORT_NAME))
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    expect(report.experiment).toBe(DETECTOR_PROBE_EXPERIMENT)
    expect(report.schemaVersion).toBe(1)
    expect((report.configuration as Record<string, unknown>).recognizer).toBe('unchanged')
    // The PHI-free detector geometry digest is preserved in the report.
    expect((report.documents as Record<string, unknown>[])[0]?.detectorRegionGeometrySha256).toBe(
      digest,
    )
  })
})

describe('runDetectorProbe provenance, configuration and failures', () => {
  it('reports a provenance mismatch and an unknown provenance as partial', async () => {
    const dir = engineDir()
    const mismatch = await probe(dir, pageResult(), {
      diagnosticsPath: diagnostics(dir, 'other-commit', 'mismatch.txt'),
    })
    expect(mismatch.summary.status).toBe('partial')
    expect(mismatch.summary.reason).toBe('provenance_mismatch')

    const unknown = await probe(engineDir(), pageResult(), { diagnosticsPath: undefined })
    expect(unknown.summary.status).toBe('partial')
    expect(unknown.summary.reason).toBe('provenance_unknown')
  })

  it('reports a configuration mismatch as partial', async () => {
    const { summary } = await probe(
      engineDir(),
      pageResult({
        documents: [
          doc({
            diagnosticsConfiguration: { preprocessingEnabled: true, layoutMode: 'geometric' },
          }),
        ],
      }),
    )

    expect(summary.status).toBe('partial')
    expect(summary.reason).toBe('configuration_mismatch')
  })

  it('reports a document error as an error', async () => {
    const { summary } = await probe(
      engineDir(),
      pageResult({ documents: [doc({ status: 'error', reason: 'recognition_failed' })] }),
    )

    expect(summary.status).toBe('error')
    expect(summary.reason).toBe('recognition_failed')
  })

  it('surfaces a timeout as a stable error without hiding it', async () => {
    const { summary } = await probe(
      engineDir(),
      {},
      { timeoutMs: 5, processingTimeoutMs: 5, engineInitTimeoutMs: 5 },
      true,
    )

    expect(summary.status).toBe('error')
    expect(summary.reason).toBe('probe_timeout')
  })
})

describe('writeDetectorProbeErrorReport', () => {
  it('writes a technical control error report without a message', () => {
    const dir = engineDir()
    const path = writeDetectorProbeErrorReport(dir, 'probe_threw')

    expect(path).toBe(join(dir, DETECTOR_PROBE_REPORT_NAME))
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    expect(report.experiment).toBe(DETECTOR_PROBE_EXPERIMENT)
    expect(report.status).toBe('error')
    // A technical error report never carries a human-readable message.
    expect(report.message).toBeNull()
  })
})

/** A fully valid nested recovery record of the `detector-probe.json` contract. */
const recoveryRecord = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  distancePolicy: DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY,
  status: 'candidate-only',
  reason: 'candidate-formed',
  strictOutcome: 'no-term',
  candidate: 'Фибриляция предсрдий',
  matches: [
    {
      tokens: ['фибриляция', 'предсрдий'],
      stems: ['фибрилляц', 'предсерд'],
      distances: [1, 1],
      clauseIndex: 0,
    },
  ],
  codeEvidence: null,
  ...over,
})

describe('mapDiagnosisRecoveryProbe', () => {
  it('copies a valid record and validates its matches', () => {
    const record = recoveryRecord()

    expect(mapDiagnosisRecoveryProbe(record)).toEqual(record)
  })

  it('maps an absent record to null so it is never mistaken for a result', () => {
    expect(mapDiagnosisRecoveryProbe(undefined)).toBeNull()
    expect(mapDiagnosisRecoveryProbe(null)).toBeNull()
  })

  it('keeps a legitimate no-candidate distinct from an invalid record', () => {
    const noCandidate = recoveryRecord({
      status: 'no-candidate',
      reason: 'no-fuzzy-pair',
      candidate: null,
      matches: [],
    })

    expect(mapDiagnosisRecoveryProbe(noCandidate)?.status).toBe('no-candidate')
    expect(mapDiagnosisRecoveryProbe(noCandidate)?.reason).toBe('no-fuzzy-pair')

    const invalid = mapDiagnosisRecoveryProbe(recoveryRecord({ status: 'surprise' }))
    expect(invalid?.status).toBe(DETECTOR_PROBE_RECOVERY_INVALID_STATUS)
    expect(invalid?.reason).toBe(DETECTOR_PROBE_RECOVERY_INVALID_REASON)
    expect(invalid?.candidate).toBeNull()
    expect(invalid?.matches).toEqual([])
  })

  it('rejects a record with a malformed match', () => {
    const badTokens = recoveryRecord({
      matches: [{ tokens: ['only-one'], stems: ['a', 'b'], distances: [1, 1], clauseIndex: 0 }],
    })
    const badDistance = recoveryRecord({
      matches: [
        {
          tokens: ['a', 'b'],
          stems: ['c', 'd'],
          distances: [1, 1.5],
          clauseIndex: 0,
        },
      ],
    })
    const negativeIndex = recoveryRecord({
      matches: [{ tokens: ['a', 'b'], stems: ['c', 'd'], distances: [1, 1], clauseIndex: -1 }],
    })

    expect(mapDiagnosisRecoveryProbe(badTokens)?.status).toBe('invalid')
    expect(mapDiagnosisRecoveryProbe(badDistance)?.status).toBe('invalid')
    expect(mapDiagnosisRecoveryProbe(negativeIndex)?.status).toBe('invalid')
  })

  it('rejects an unknown reason or strict outcome', () => {
    expect(mapDiagnosisRecoveryProbe(recoveryRecord({ reason: 'made-up' }))?.status).toBe('invalid')
    expect(mapDiagnosisRecoveryProbe(recoveryRecord({ strictOutcome: 'made-up' }))?.status).toBe(
      'invalid',
    )
  })

  it('reports the recovery error status from the worker unchanged', () => {
    const error = recoveryRecord({
      status: 'error',
      reason: 'recovery-error',
      strictOutcome: null,
      candidate: null,
      matches: [],
      codeEvidence: null,
    })

    expect(mapDiagnosisRecoveryProbe(error)?.status).toBe('error')
    expect(mapDiagnosisRecoveryProbe(error)?.reason).toBe('recovery-error')
  })
})

describe('detector probe recovery distance policy', () => {
  it('matches the extractor policy', () => {
    expect(DETECTOR_PROBE_RECOVERY_DISTANCE_POLICY).toEqual(
      ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY,
    )
  })
})

describe('runDetectorProbe diagnosis recovery compatibility', () => {
  it('adds the nested recovery record without removing the previous fields', async () => {
    const dir = engineDir()
    const { summary } = await probe(
      dir,
      pageResult({ documents: [doc({ diagnosisRecoveryProbe: recoveryRecord() })] }),
    )

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}

    // Additive: every previous key survives...
    expect(document.file).toBe('a.jpg')
    expect(document.status).toBe('completed')
    expect(document).toHaveProperty('extractionResult')
    expect(document).toHaveProperty('diagnosticsConfiguration')
    expect(document).toHaveProperty('diagnosticsText')
    // ...and the new nested key is present and validated.
    expect((document.diagnosisRecoveryProbe as Record<string, unknown>).status).toBe(
      'candidate-only',
    )
  })

  it('does not fail the run when the recovery record is unreadable', async () => {
    const dir = engineDir()
    const { summary } = await probe(
      dir,
      pageResult({ documents: [doc({ diagnosisRecoveryProbe: 'not-an-object' })] }),
    )

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}
    expect((document.diagnosisRecoveryProbe as Record<string, unknown>).status).toBe('invalid')
  })
})

/** A fully valid nested diagnosis-line retry record of the contract. */
const retryVariant = (over: Record<string, unknown> = {}) => ({
  id: 'full-line',
  status: 'recognized',
  reason: 'recognized',
  coordinateSpace: 'original-image',
  inferenceAttempted: true,
  start: 0,
  end: 1,
  inputWidth: 320,
  inputHeight: 48,
  bounds: { x: 10, y: 20, width: 100, height: 30 },
  rotation: null,
  rawText: 'Фибриляция предсрдий',
  strictDiagnosticValue: 'Фибрилляция предсердий',
  observedCode: null,
  observedCodeStatus: 'absent',
  evidence: 'partial',
  ...over,
})

const skippedVariant = (id: string, reason: string) =>
  retryVariant({
    id,
    status: 'skipped',
    reason,
    inferenceAttempted: false,
    start: null,
    end: null,
    inputWidth: 0,
    inputHeight: 0,
    bounds: null,
    rawText: null,
    strictDiagnosticValue: null,
    observedCode: null,
    observedCodeStatus: 'absent',
    evidence: 'none',
  })

const retryRecord = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 2,
  status: 'completed',
  reason: 'completed',
  selectedBlockId: 'block-2',
  firstPassText: 'Основное заболевание: Фибриляция предсрдий',
  firstPassOutcome: 'no-term',
  sourceGeometry: {
    coordinateSpace: 'original-image',
    x: 220,
    y: 700,
    width: 900,
    height: 34,
    rotated: false,
    rotation: null,
  },
  margin: 0.02,
  variants: [
    retryVariant(),
    skippedVariant('diagnosis-body', 'separator-absent'),
    skippedVariant('code-prefix', 'insufficient-tokens'),
  ],
  disagreement: false,
  requestedCount: 1,
  inferenceCount: 1,
  skippedCount: 2,
  startedAt: '2026-01-01T00:00:00.000Z',
  durationMs: 12,
  ...over,
})

describe('mapDiagnosisLineRetryProbe', () => {
  it('copies a valid record and its variants', () => {
    const record = retryRecord()

    const mapped = mapDiagnosisLineRetryProbe(record)
    expect(mapped).toEqual(record)
    expect(mapped?.variants).toHaveLength(3)
    expect(mapped?.variants[0]?.bounds).toEqual({ x: 10, y: 20, width: 100, height: 30 })
  })

  it('maps an absent record to null so it is never mistaken for a result', () => {
    expect(mapDiagnosisLineRetryProbe(undefined)).toBeNull()
    expect(mapDiagnosisLineRetryProbe(null)).toBeNull()
  })

  it('accepts the integration-only unavailable reason', () => {
    const unavailable = retryRecord({
      status: 'error',
      reason: DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON,
      selectedBlockId: null,
      firstPassText: null,
      firstPassOutcome: null,
      sourceGeometry: null,
      margin: null,
      variants: [],
      requestedCount: 0,
      inferenceCount: 0,
      skippedCount: 0,
    })

    const mapped = mapDiagnosisLineRetryProbe(unavailable)
    expect(mapped?.status).toBe('error')
    expect(mapped?.reason).toBe(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON)
  })

  it('replaces an unreadable record with a fixed invalid record', () => {
    const invalid = mapDiagnosisLineRetryProbe(retryRecord({ status: 'surprise' }))

    expect(invalid?.status).toBe(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS)
    expect(invalid?.reason).toBe(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_REASON)
    expect(invalid?.variants).toEqual([])
    expect(invalid?.selectedBlockId).toBeNull()
    expect(mapDiagnosisLineRetryProbe('not-an-object')?.status).toBe(
      DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_INVALID_STATUS,
    )
  })

  it('rejects a malformed variant or an out-of-range fraction', () => {
    const badBounds = retryRecord({
      variants: [retryVariant({ bounds: { x: 1, y: 2 } })],
      skippedCount: 0,
      requestedCount: 1,
      inferenceCount: 1,
    })
    const badFraction = retryRecord({
      variants: [retryVariant({ start: 1.5 })],
      skippedCount: 0,
    })
    const unknownCodeStatus = retryRecord({
      variants: [retryVariant({ observedCodeStatus: 'made-up' })],
      skippedCount: 0,
    })

    expect(mapDiagnosisLineRetryProbe(badBounds)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(badFraction)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(unknownCodeStatus)?.status).toBe('invalid')
  })

  it('rejects more than three variants', () => {
    const four = retryRecord({
      variants: [
        retryVariant(),
        skippedVariant('diagnosis-body', 'separator-absent'),
        skippedVariant('code-prefix', 'insufficient-tokens'),
        retryVariant({ id: 'full-line' }),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(four)?.status).toBe('invalid')
  })

  it('rejects counts that contradict the statuses', () => {
    // A completed record whose inference count does not match the variants the
    // reader actually marked, or that exceeds the requests sent, is invalid.
    const mismatchedInference = retryRecord({ inferenceCount: 2 })
    const overRequested = retryRecord({ requestedCount: 0, inferenceCount: 1 })
    const badSkipped = retryRecord({ skippedCount: 1 })
    const terminalWithVariants = retryRecord({
      status: 'skipped',
      reason: 'no-runnable-variant',
      requestedCount: 0,
      inferenceCount: 0,
      skippedCount: 0,
      variants: [skippedVariant('full-line', 'separator-absent')],
    })

    expect(mapDiagnosisLineRetryProbe(mismatchedInference)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(overRequested)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(badSkipped)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(terminalWithVariants)?.status).toBe('invalid')
  })

  it('rejects a reversed or degenerate interval', () => {
    // `start < end` is required; a reversed or collapsed interval is refused.
    const reversed = retryRecord({
      variants: [retryVariant({ start: 0.8, end: 0.2 })],
      requestedCount: 1,
      inferenceCount: 1,
      skippedCount: 0,
    })
    const collapsed = retryRecord({
      variants: [retryVariant({ start: 0.5, end: 0.5 })],
      requestedCount: 1,
      inferenceCount: 1,
      skippedCount: 0,
    })

    expect(mapDiagnosisLineRetryProbe(reversed)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(collapsed)?.status).toBe('invalid')
  })

  it('rejects a non-positive size', () => {
    const negativeBounds = retryRecord({
      variants: [retryVariant({ bounds: { x: 1, y: 2, width: -3, height: 4 } })],
    })
    const zeroBounds = retryRecord({
      variants: [retryVariant({ bounds: { x: 1, y: 2, width: 0, height: 4 } })],
    })
    const zeroThickness = retryRecord({
      variants: [retryVariant({ rotation: { angle: 0, length: 100, thickness: 0 } })],
    })
    const negativeSourceWidth = retryRecord({
      sourceGeometry: {
        coordinateSpace: 'original-image',
        x: 0,
        y: 0,
        width: -1,
        height: 34,
        rotated: false,
        rotation: null,
      },
    })

    expect(mapDiagnosisLineRetryProbe(negativeBounds)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(zeroBounds)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(zeroThickness)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(negativeSourceWidth)?.status).toBe('invalid')
  })

  it('rejects a duplicated or reordered variant plan', () => {
    const duplicated = retryRecord({
      variants: [
        retryVariant(),
        retryVariant(),
        skippedVariant('code-prefix', 'insufficient-tokens'),
      ],
    })
    const reordered = retryRecord({
      variants: [
        retryVariant({ id: 'diagnosis-body' }),
        retryVariant(),
        skippedVariant('code-prefix', 'insufficient-tokens'),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(duplicated)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(reordered)?.status).toBe('invalid')
  })

  it('rejects contradictory status, reason and inference combinations', () => {
    const recognizedCropFailed = retryRecord({
      variants: [retryVariant({ reason: 'crop-failed' })],
    })
    const refusedWithInference = retryRecord({
      variants: [
        retryVariant({
          status: 'refused',
          reason: 'crop-refused',
          inferenceAttempted: true,
          rawText: null,
          strictDiagnosticValue: null,
          observedCodeStatus: 'absent',
          evidence: 'none',
        }),
      ],
    })
    const recognizedWithoutInference = retryRecord({
      variants: [retryVariant({ inferenceAttempted: false })],
    })
    const skippedWithInterval = retryRecord({
      variants: [
        retryVariant({
          status: 'skipped',
          reason: 'separator-absent',
          inferenceAttempted: false,
          rawText: null,
          strictDiagnosticValue: null,
          observedCodeStatus: 'absent',
          evidence: 'none',
        }),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(recognizedCropFailed)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(refusedWithInference)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(recognizedWithoutInference)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(skippedWithInterval)?.status).toBe('invalid')
  })

  it('rejects a variant whose status, raw text and geometry disagree', () => {
    const recognizedEmptyText = retryRecord({
      variants: [retryVariant({ rawText: '' })],
    })
    const recognizedNoInput = retryRecord({
      variants: [retryVariant({ inputWidth: 0, inputHeight: 0 })],
    })
    const failedWithText = retryRecord({
      variants: [
        retryVariant({
          status: 'failed',
          reason: 'crop-failed',
          inferenceAttempted: false,
          rawText: 'Фибриляция',
          strictDiagnosticValue: null,
          observedCodeStatus: 'absent',
          evidence: 'none',
        }),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(recognizedEmptyText)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(recognizedNoInput)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(failedWithText)?.status).toBe('invalid')
  })

  it('keeps exact, partial and absent evidence distinct', () => {
    // A helper that keeps the full three-variant plan while overriding the
    // control `full-line` variant under test.
    const completedWith = (over: Record<string, unknown>) =>
      retryRecord({
        variants: [
          retryVariant(over),
          skippedVariant('diagnosis-body', 'separator-absent'),
          skippedVariant('code-prefix', 'insufficient-tokens'),
        ],
      })
    // A complete label needs its own strict value and a full observed code.
    const complete = completedWith({
      strictDiagnosticValue: 'I48.0 Пароксизмальная фибрилляция предсердий',
      observedCode: 'I48.0',
      observedCodeStatus: 'observed-i48',
      evidence: 'complete',
    })
    const completeWithoutCode = completedWith({
      strictDiagnosticValue: 'I48.0 Пароксизмальная фибрилляция предсердий',
      evidence: 'complete',
    })
    // A partial label requires at least one positive observation.
    const partialWithoutObservation = completedWith({
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'partial',
    })
    // A none label carries no strict value and no observed code.
    const noneWithObservation = completedWith({ evidence: 'none' })
    // The `code-prefix` variant never carries a strict value.
    const prefixWithStrict = retryRecord({
      requestedCount: 3,
      inferenceCount: 3,
      skippedCount: 0,
      variants: [
        retryVariant(),
        retryVariant({ id: 'diagnosis-body' }),
        retryVariant({ id: 'code-prefix' }),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(complete)?.status).toBe('completed')
    expect(mapDiagnosisLineRetryProbe(completeWithoutCode)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(partialWithoutObservation)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(noneWithObservation)?.status).toBe('invalid')
    expect(mapDiagnosisLineRetryProbe(prefixWithStrict)?.status).toBe('invalid')
  })

  it('accepts a recognized variant whose incomplete code prefix stays unresolved', () => {
    // The producer emits `unresolved` with a null code for a fragment that
    // opens with a code-like but incomplete prefix (e.g.
    // `I48 фибрилляция предсердий`); such a variant must not invalidate the
    // whole nested record.
    const completedWith = (over: Record<string, unknown>) =>
      retryRecord({
        variants: [
          retryVariant(over),
          skippedVariant('diagnosis-body', 'separator-absent'),
          skippedVariant('code-prefix', 'insufficient-tokens'),
        ],
      })
    const unresolved = completedWith({
      rawText: 'I48 фибрилляция предсердий',
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'unresolved',
      evidence: 'partial',
    })
    // An `unresolved` status never carries a full code, so a non-null code is
    // contradictory.
    const unresolvedWithCode = completedWith({
      observedCode: 'I48.0',
      observedCodeStatus: 'unresolved',
      evidence: 'partial',
    })

    const mapped = mapDiagnosisLineRetryProbe(unresolved)
    expect(mapped?.status).toBe('completed')
    expect(mapped?.variants[0]?.observedCodeStatus).toBe('unresolved')
    expect(mapped?.variants[0]?.observedCode).toBeNull()
    expect(mapDiagnosisLineRetryProbe(unresolvedWithCode)?.status).toBe('invalid')
  })

  it('distinguishes a refused, a failed and a skipped variant', () => {
    const refused = retryVariant({
      status: 'refused',
      reason: 'crop-refused',
      inferenceAttempted: false,
      rawText: null,
      strictDiagnosticValue: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    })
    const failed = retryVariant({
      id: 'diagnosis-body',
      status: 'failed',
      reason: 'crop-failed',
      inferenceAttempted: false,
      inputWidth: 0,
      inputHeight: 0,
      bounds: null,
      rotation: null,
      rawText: null,
      strictDiagnosticValue: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    })
    const skipped = skippedVariant('code-prefix', 'separator-absent')
    const record = retryRecord({
      requestedCount: 2,
      inferenceCount: 0,
      skippedCount: 1,
      variants: [refused, failed, skipped],
    })

    const mapped = mapDiagnosisLineRetryProbe(record)
    expect(mapped?.status).toBe('completed')
    expect(mapped?.variants.map((variant) => variant.status)).toEqual([
      'refused',
      'failed',
      'skipped',
    ])
    expect(mapped?.requestedCount).toBe(2)
    expect(mapped?.inferenceCount).toBe(0)
  })

  it('rejects a request count that does not match the sent variants', () => {
    // Two variants were sent (recognized and refused) but the record claims one.
    const underCounted = retryRecord({
      requestedCount: 1,
      inferenceCount: 1,
      skippedCount: 1,
      variants: [
        retryVariant(),
        retryVariant({
          id: 'diagnosis-body',
          status: 'refused',
          reason: 'crop-refused',
          inferenceAttempted: false,
          rawText: null,
          strictDiagnosticValue: null,
          observedCodeStatus: 'absent',
          evidence: 'none',
        }),
        skippedVariant('code-prefix', 'insufficient-tokens'),
      ],
    })

    expect(mapDiagnosisLineRetryProbe(underCounted)?.status).toBe('invalid')
  })

  it('accepts a completed record whose inference count differs from its requests', () => {
    const refused = retryVariant({
      id: 'diagnosis-body',
      status: 'refused',
      reason: 'crop-refused',
      inferenceAttempted: false,
      rawText: null,
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    })
    const failed = retryVariant({
      id: 'code-prefix',
      status: 'failed',
      reason: 'crop-failed',
      inferenceAttempted: false,
      inputWidth: 0,
      inputHeight: 0,
      bounds: null,
      rotation: null,
      rawText: null,
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    })
    const partial = retryRecord({
      requestedCount: 3,
      inferenceCount: 1,
      skippedCount: 0,
      variants: [retryVariant(), refused, failed],
    })
    expect(mapDiagnosisLineRetryProbe(partial)?.status).toBe('completed')
    expect(mapDiagnosisLineRetryProbe(partial)?.inferenceCount).toBe(1)
  })

  it('accepts an error record whose inference count is unknown', () => {
    const unknown = retryRecord({
      status: 'error',
      reason: 'error',
      selectedBlockId: null,
      firstPassText: null,
      firstPassOutcome: null,
      sourceGeometry: null,
      margin: null,
      variants: [],
      requestedCount: 0,
      inferenceCount: null,
      skippedCount: 0,
    })

    const mapped = mapDiagnosisLineRetryProbe(unknown)
    expect(mapped?.status).toBe('error')
    expect(mapped?.inferenceCount).toBeNull()
  })
})

describe('runDetectorProbe diagnosis-line retry compatibility', () => {
  it('adds the nested retry record without removing the previous fields', async () => {
    const dir = engineDir()
    const { summary } = await probe(
      dir,
      pageResult({ documents: [doc({ diagnosisLineRetryProbe: retryRecord() })] }),
    )

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}

    expect(document.file).toBe('a.jpg')
    expect(document.status).toBe('completed')
    expect(document).toHaveProperty('extractionResult')
    expect(document).toHaveProperty('diagnosisRecoveryProbe')
    expect(document).toHaveProperty('diagnosticsText')
    expect((document.diagnosisLineRetryProbe as Record<string, unknown>).status).toBe('completed')
  })

  it('does not fail the run when the retry record is unreadable', async () => {
    const dir = engineDir()
    const { summary } = await probe(
      dir,
      pageResult({ documents: [doc({ diagnosisLineRetryProbe: 'not-an-object' })] }),
    )

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}
    expect((document.diagnosisLineRetryProbe as Record<string, unknown>).status).toBe('invalid')
  })

  it('keeps the whole base report when a nested record is malformed', async () => {
    const dir = engineDir()
    const { summary } = await probe(
      dir,
      pageResult({
        documents: [
          doc({
            extractionResult: { atrialFibrillationType: 'I48.0', fullName: 'Иванов И. И.' },
            diagnosticsText: '[1] META\n[5] EXTRACTION',
            diagnosisRecoveryProbe: 'broken',
            diagnosisLineRetryProbe: { schemaVersion: 1, status: 'completed' },
          }),
        ],
      }),
    )

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}
    // The ordinary report survives next to the two fixed invalid records.
    expect(document.status).toBe('completed')
    expect(document.file).toBe('a.jpg')
    expect((document.extractionResult as Record<string, unknown>).atrialFibrillationType).toBe(
      'I48.0',
    )
    expect(document.diagnosticsText).toContain('[5]')
    expect((document.diagnosisRecoveryProbe as Record<string, unknown>).status).toBe('invalid')
    expect((document.diagnosisLineRetryProbe as Record<string, unknown>).status).toBe('invalid')
  })

  it('serializes an ordinary document whose nested diagnostic records are absent', async () => {
    const dir = engineDir()
    const { summary } = await probe(dir, pageResult({ documents: [doc()] }))

    expect(summary.status).toBe('completed')
    const report = read(dir, DETECTOR_PROBE_REPORT_NAME)
    const document = (report.documents as Record<string, unknown>[])[0] ?? {}
    expect(document.status).toBe('completed')
    // An absent nested record is a legitimate `null`, never a fabricated
    // negative result.
    expect(document.diagnosisRecoveryProbe).toBeNull()
    expect(document.diagnosisLineRetryProbe).toBeNull()
  })
})
