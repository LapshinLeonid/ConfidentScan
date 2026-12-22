import { describe, expect, it } from 'vitest'

import {
  ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY,
  describeAtrialFibrillationRecoveryCandidate,
} from '@/application/services/AtrialFibrillationExtractor.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { PipelineDiagnosticsReport } from '@/domain/diagnostics/index.ts'
import type { ImageSource } from '@/domain/image/ImageSource.ts'
import type { OCRPreprocessingDiagnostics } from '@confidentscan/image-processing'
import {
  DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON,
  DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION,
  DETECTOR_PROBE_LAYOUT_MODE,
  DETECTOR_PROBE_RECOVERY_ERROR_REASON,
  DETECTOR_PROBE_RECOVERY_REASONS,
  DETECTOR_PROBE_RECOVERY_STATUSES,
  buildDetectorProbeReport,
  buildDiagnosisRecoveryProbe,
  guardRecoveryAgainstStrictValue,
  parseDiagnosticsConfiguration,
  summarizeDetectorPipeline,
  toPreprocessingSummary,
} from '../helpers/appBrowserModules.ts'
import { MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS } from '../../apps/medical-parser/src/infrastructure/workers/ocrEngineFactories.ts'
import {
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION as MAPPER_RETRY_SCHEMA_VERSION,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON as MAPPER_RETRY_UNAVAILABLE_REASON,
} from '../../scripts/ocr-dump/run-detector-probe.mjs'
import { completeDischargeOCRDocument, stackFixtureLines } from '../helpers/ocrDocumentFixtures.ts'

/** Build a minimal pipeline report for the pure summary helper. */
function report(overrides: Partial<PipelineDiagnosticsReport> = {}): PipelineDiagnosticsReport {
  return {
    applicationVersion: '0.0.0-test',
    processingDate: '2026-01-01T00:00:00.000Z',
    preprocessingEnabled: true,
    models: [
      { role: 'detector', id: '/assets/det.onnx', sha256: 'aa', byteLength: 10 },
      { role: 'recognizer', id: '/assets/rec.onnx', sha256: null, byteLength: null },
    ],
    dictionary: { size: 42, useSpaceChar: true, sha256: 'bb' },
    stages: [
      {
        stage: 'preprocessing',
        durationMs: 3,
        inputs: [],
        outputs: [],
        regionCount: 0,
        regions: [],
        crops: [],
        warnings: [],
        errors: [],
      },
      {
        stage: 'detection',
        durationMs: 120,
        inputs: [{ shape: [1, 3, 1920, 1088], min: 0, max: 1, mean: 0.4 }],
        outputs: [{ shape: [1, 1, 1920, 1088], min: 0, max: 0.9, mean: 0.1 }],
        regionCount: 7,
        regions: [{ x: 1, y: 2, width: 3, height: 4 }],
        crops: [],
        warnings: ['detector_note'],
        errors: [],
      },
      {
        stage: 'recognition',
        durationMs: 250,
        inputs: [{ shape: [7, 3, 48, 320], min: 0, max: 1, mean: 0.3 }],
        outputs: [{ shape: [7, 40, 98], min: -1, max: 1, mean: 0 }],
        regionCount: 7,
        regions: [],
        crops: [
          {
            index: 0,
            box: { x: 1, y: 2, width: 3, height: 4 },
            input: { shape: [3, 48, 320], min: 0, max: 1, mean: 0.3 },
            output: { shape: [40, 98], min: -1, max: 1, mean: 0 },
          },
          {
            index: 1,
            box: { x: 1, y: 2, width: 3, height: 4 },
            input: { shape: [3, 48, 320], min: 0, max: 1, mean: 0.3 },
            output: { shape: [40, 98], min: -1, max: 1, mean: 0 },
            role: 'additional-recognition',
          },
        ],
        warnings: [],
        errors: [],
      },
    ],
    warnings: [],
    errors: [],
    ...overrides,
  }
}

describe('apps/medical-parser/scripts/ocr-dump/detector-probe.worker.ts', () => {
  it('pins the control detector input and the tesseract layout mode', () => {
    expect(DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS).toEqual({
      upscaleFactor: 1.5,
      limitSideLength: 1920,
      sizeMultiple: 32,
    })
    expect(DETECTOR_PROBE_LAYOUT_MODE).toBe('tesseract')
  })

  it('keeps the control contract equal to the shipped Medical Parser profile', () => {
    // The probe keeps its own frozen diagnostic values; this asserts that the
    // control pass still measures the very configuration production ships, so a
    // drift between the two is caught before it invalidates a comparison.
    expect(DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS).toEqual(
      MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
    )
  })

  describe('summarizeDetectorPipeline', () => {
    it('reads the observed detector shapes, counts and stage durations', () => {
      const facts = summarizeDetectorPipeline(report())

      expect(facts.detectorInputShape).toEqual([1, 3, 1920, 1088])
      expect(facts.detectorOutputShape).toEqual([1, 1, 1920, 1088])
      expect(facts.detectorRegionCount).toBe(7)
      expect(facts.detectionDurationMs).toBe(120)
      expect(facts.recognitionDurationMs).toBe(250)
      // The tensor samples and the region/crop geometry are never retained.
      expect(JSON.stringify(facts)).not.toContain('mean')
      expect(JSON.stringify(facts)).not.toContain('regions')
    })

    it('copies the model and dictionary identities without their characters', () => {
      const facts = summarizeDetectorPipeline(report())

      expect(facts.models).toEqual([
        { role: 'detector', id: '/assets/det.onnx', sha256: 'aa', byteLength: 10 },
        { role: 'recognizer', id: '/assets/rec.onnx', sha256: null, byteLength: null },
      ])
      expect(facts.dictionary).toEqual({ size: 42, useSpaceChar: true, sha256: 'bb' })
    })

    it('reports a missing dictionary as null', () => {
      const facts = summarizeDetectorPipeline(report({ dictionary: null }))

      expect(facts.dictionary).toBeNull()
    })

    it('reports unknown detector facts as null when the stage is absent', () => {
      const facts = summarizeDetectorPipeline(report({ stages: [] }))

      expect(facts.detectorInputShape).toBeNull()
      expect(facts.detectorOutputShape).toBeNull()
      expect(facts.detectorRegionCount).toBeNull()
      expect(facts.detectionDurationMs).toBeNull()
      expect(facts.recognitionDurationMs).toBeNull()
    })
  })

  describe('parseDiagnosticsConfiguration', () => {
    it('reads the requested layout mode and the preprocessing mode', () => {
      const text = [
        'OCR DIAGNOSTICS',
        'Preprocessing: enabled',
        '[3] LAYOUT ANALYSIS',
        'Mode: tesseract',
        'Effective mode: geometric',
      ].join('\n')

      expect(parseDiagnosticsConfiguration(text)).toEqual({
        preprocessingEnabled: true,
        layoutMode: 'tesseract',
      })
    })

    it('reports a disabled preprocessing and an unknown mode as stated', () => {
      const text = ['Preprocessing: disabled', 'Mode: geometric'].join('\n')

      expect(parseDiagnosticsConfiguration(text)).toEqual({
        preprocessingEnabled: false,
        layoutMode: 'geometric',
      })
    })

    it('reports missing values as null', () => {
      expect(parseDiagnosticsConfiguration('OCR DIAGNOSTICS')).toEqual({
        preprocessingEnabled: null,
        layoutMode: null,
      })
    })
  })

  describe('toPreprocessingSummary', () => {
    it('maps the actual raster dimensions of a preprocessing run', () => {
      const preprocessing: OCRPreprocessingDiagnostics = {
        applied: true,
        steps: ['upscale', 'grayscale'],
        scale: 1,
        sourceRaster: { width: 100, height: 200 },
        analysisRaster: { width: 100, height: 200 },
        outputRaster: { width: 100, height: 200 },
        deskew: null,
      }

      expect(toPreprocessingSummary(preprocessing)).toEqual({
        applied: true,
        steps: ['upscale', 'grayscale'],
        scale: 1,
        sourceRaster: { width: 100, height: 200 },
        analysisRaster: { width: 100, height: 200 },
        outputRaster: { width: 100, height: 200 },
      })
    })

    it('reports an absent preprocessing as null', () => {
      expect(toPreprocessingSummary(null)).toBeNull()
    })
  })
})

const DIAGNOSIS_TITLE = 'Заключительный клинический диагноз'

/** Build a synthetic diagnosis section for the recovery probe. */
function diagnosisSection(text: string, title: string | null = DIAGNOSIS_TITLE): DocumentSection {
  return { type: 'diagnosis', title, text, bounds: { x: 0, y: 0, width: 300, height: 40 } }
}

/** Minimal image source; only its identifier is used by the report builder. */
const probeSource: ImageSource = {
  id: 'doc-1',
  name: 'a.jpg',
  blob: new Blob([]),
  width: 2480,
  height: 3508,
  mimeType: 'image/jpeg',
}

describe('buildDiagnosisRecoveryProbe', () => {
  it('keeps a strict extracted value and never emits a candidate-only fragment', () => {
    const value = 'I48.0 Пароксизмальная фибрилляция предсердий'
    const probe = buildDiagnosisRecoveryProbe([diagnosisSection(value)], value)

    expect(probe.schemaVersion).toBe(DETECTOR_PROBE_DIAGNOSIS_RECOVERY_SCHEMA_VERSION)
    expect(probe.distancePolicy).toEqual(ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY)
    expect(probe.status).toBe('not-applicable')
    expect(probe.reason).toBe('strict-outcome-not-no-term')
    expect(probe.candidate).toBeNull()
    expect(probe.matches).toEqual([])
  })

  it('never turns a candidate-only fragment into a value when the strict value is present', () => {
    // The strict extraction can restore the leading code from the bounded
    // prefix evidence, so the section-level analyzer still sees `no-term`
    // while the document-level value exists; the fragment must stay a fragment.
    const probe = buildDiagnosisRecoveryProbe(
      [diagnosisSection('Фибриляция предсрдий')],
      'I48.0 Пароксизмальная фибрилляция предсердий',
    )

    expect(probe.status).toBe('not-applicable')
    expect(probe.reason).toBe('strict-outcome-not-no-term')
    expect(probe.candidate).toBeNull()
  })

  it('traces the candidate and its evidence for a damaged no-term pair', () => {
    const probe = buildDiagnosisRecoveryProbe([diagnosisSection('Фибриляция предсрдий')], null)

    expect(probe.status).toBe('candidate-only')
    expect(probe.reason).toBe('candidate-formed')
    expect(probe.strictOutcome).toBe('no-term')
    expect(probe.candidate).toBe('Фибриляция предсрдий')
    expect(probe.matches).toEqual([
      {
        tokens: ['фибриляция', 'предсрдий'],
        stems: ['фибрилляц', 'предсерд'],
        distances: [1, 1],
        clauseIndex: 0,
      },
    ])
  })

  it('states an explicit refusal when no fuzzy pair is found', () => {
    const probe = buildDiagnosisRecoveryProbe([diagnosisSection('Фибриляция')], null)

    expect(probe.status).toBe('no-candidate')
    expect(probe.reason).toBe('no-fuzzy-pair')
    expect(probe.candidate).toBeNull()
    expect(probe.matches).toEqual([])
  })

  it('records a technical error without a message when the recovery throws', () => {
    const malformed = [
      {
        type: 'diagnosis',
        title: DIAGNOSIS_TITLE,
        text: null,
        bounds: { x: 0, y: 0, width: 1, height: 1 },
      },
    ] as unknown as DocumentSection[]

    const probe = buildDiagnosisRecoveryProbe(malformed, null)

    expect(probe.status).toBe('error')
    expect(probe.reason).toBe(DETECTOR_PROBE_RECOVERY_ERROR_REASON)
    expect(probe.strictOutcome).toBeNull()
    expect(probe.candidate).toBeNull()
    expect(probe.matches).toEqual([])
  })

  it('keeps the guarded result unchanged when the strict value is absent', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosisSection('Фибриляция предсрдий'),
    ])

    expect(guardRecoveryAgainstStrictValue(result, null)).toBe(result)
    expect(guardRecoveryAgainstStrictValue(result, 'present').status).toBe('not-applicable')
  })
})

describe('detector probe recovery contract', () => {
  it('exposes the fixed status and reason sets', () => {
    expect(DETECTOR_PROBE_RECOVERY_STATUSES).toEqual([
      'not-applicable',
      'no-candidate',
      'blocked',
      'ambiguous',
      'candidate-only',
      'error',
    ])
    expect(DETECTOR_PROBE_RECOVERY_REASONS).toContain('recovery-error')
    expect(DETECTOR_PROBE_RECOVERY_REASONS).toContain('candidate-formed')
  })
})

describe('buildDetectorProbeReport diagnosis recovery', () => {
  it('adds the recovery record next to an unchanged extraction result', () => {
    const parts = buildDetectorProbeReport(probeSource, completeDischargeOCRDocument())

    expect(parts.extractionResult.atrialFibrillationType).toBe(
      'I48.0 Пароксизмальная фибрилляция предсердий',
    )
    expect(parts.diagnosisRecoveryProbe.status).toBe('not-applicable')
    expect(parts.diagnosisRecoveryProbe.reason).toBe('strict-outcome-not-no-term')
    // The standard `[1]`–`[5]` report is still rendered unchanged.
    expect(parts.diagnosticsText).toContain('[1]')
  })

  it('states an explicit recovery status for a damaged diagnosis without changing extraction', () => {
    const ocr = stackFixtureLines([
      { text: 'Сведения о пациенте', role: 'heading' },
      { text: 'Заключительный клинический диагноз', role: 'heading' },
      { text: 'Фибриляция предсрдий' },
    ])

    const parts = buildDetectorProbeReport(probeSource, ocr)

    expect(parts.extractionResult.atrialFibrillationType).toBeNull()
    expect(parts.diagnosisRecoveryProbe.status).toBe('candidate-only')
    expect(parts.diagnosticsText).toContain('[5]')
  })
})

describe('detector probe diagnosis-line retry contract', () => {
  it('keeps the worker constants equal to the Node mapping stage', () => {
    // The worker and the Node mapper both repeat the nested schema contract;
    // this asserts the two stay equal so a drift is caught before it invalidates
    // a report.
    expect(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION).toBe(MAPPER_RETRY_SCHEMA_VERSION)
    expect(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON).toBe(
      MAPPER_RETRY_UNAVAILABLE_REASON,
    )
  })
})
