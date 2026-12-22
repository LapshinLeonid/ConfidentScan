import { describe, expect, it, vi } from 'vitest'

import type { OCRDocument } from '@/domain/ocr/OCRDocument.ts'
import type { PipelineDiagnosticsReport } from '@/domain/diagnostics/index.ts'

import {
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
  DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON,
  runProbe,
} from '../helpers/appBrowserModules.ts'
import { completeDischargeOCRDocument } from '../helpers/ocrDocumentFixtures.ts'

/** One scripted recognition the stub engine answers. */
interface ProbeScenario {
  /** Document the stub returns and offers to the inspector. */
  readonly document: OCRDocument

  /** Whether the stub invokes the diagnostic inspector at all. */
  readonly invokeInspector: boolean

  /** How the stub slice reader behaves. */
  readonly reader: 'recognized' | 'throw'
}

const harness = vi.hoisted(() => ({
  scenarios: [] as ProbeScenario[],
  callIndex: 0,
  inspectorCalls: 0,
  readerCalls: 0,
  lastRequests: [] as Array<{ id: string; start: number; end: number }>,
  errors: [] as string[],
}))

vi.mock('@/infrastructure/ocr/PaddleOcrEngine.ts', () => {
  /** Build a trivial per-character CTC alignment for one line. */
  const alignmentFor = (text: string): unknown[] =>
    Array.from({ length: text.length }, (_unused, index) => ({
      offset: index,
      length: 1,
      startStep: index * 10,
      endStepExclusive: (index + 1) * 10,
    }))

  /** Minimal pipeline report so the probe records a `completed` document. */
  const pipelineReport = (): PipelineDiagnosticsReport => ({
    applicationVersion: '0.0.0-test',
    processingDate: '2026-01-01T00:00:00.000Z',
    preprocessingEnabled: true,
    models: [{ role: 'detector', id: '/assets/det.onnx', sha256: 'aa', byteLength: 10 }],
    dictionary: { size: 42, useSpaceChar: true, sha256: 'bb' },
    stages: [
      {
        stage: 'detection',
        durationMs: 100,
        inputs: [{ shape: [1, 3, 1920, 1088], min: 0, max: 1, mean: 0.4 }],
        outputs: [{ shape: [1, 1, 1920, 1088], min: 0, max: 0.9, mean: 0.1 }],
        regionCount: 3,
        regions: [{ x: 1, y: 2, width: 3, height: 4 }],
        crops: [],
        warnings: [],
        errors: [],
      },
    ],
    warnings: [],
    errors: [],
  })

  return {
    PaddleOcrEngine: class {
      private readonly options: {
        readonly pipelineDiagnostics?: (report: PipelineDiagnosticsReport) => void
        readonly inspectRecognizedDocument?: (context: unknown) => void | Promise<void>
      }

      constructor(options: {
        readonly pipelineDiagnostics?: (report: PipelineDiagnosticsReport) => void
        readonly inspectRecognizedDocument?: (context: unknown) => void | Promise<void>
      }) {
        this.options = options
      }

      initialize(): Promise<void> {
        return Promise.resolve()
      }

      terminate(): Promise<void> {
        return Promise.resolve()
      }

      async recognize(): Promise<OCRDocument> {
        const index = harness.callIndex
        harness.callIndex += 1
        const scenario = harness.scenarios[index] ?? harness.scenarios[harness.scenarios.length - 1]
        if (scenario === undefined) {
          throw new Error('The probe stub has no scenario to answer')
        }
        const document = scenario.document
        this.options.pipelineDiagnostics?.(pipelineReport())

        if (scenario.invokeInspector && this.options.inspectRecognizedDocument) {
          harness.inspectorCalls += 1
          const blocks = document.blocks.map((block) => ({
            blockId: block.id,
            line: {
              index: 0,
              text: block.text,
              confidence: 0.9,
              alignment: alignmentFor(block.text),
              timeSteps: block.text.length * 10,
              geometry: block.bounds,
            },
          }))
          const recognizeLineSlices = (
            requests: ReadonlyArray<{ id: string; blockId: string; start: number; end: number }>,
          ): Promise<unknown[]> => {
            harness.readerCalls += 1
            harness.lastRequests = requests.map((request) => ({
              id: request.id,
              start: request.start,
              end: request.end,
            }))
            if (scenario.reader === 'throw') {
              return Promise.reject(new Error('crop failure'))
            }
            return Promise.resolve(
              requests.map((request) => ({
                id: request.id,
                blockId: request.blockId,
                coordinateSpace: 'original-image',
                bounds: { x: 10, y: 20, width: 100, height: 30 },
                inputWidth: 320,
                inputHeight: 48,
                text: 'Фибриляция предсрдий',
                alignment: [],
                rotation: null,
                recognized: true,
                refused: false,
                inferenceAttempted: true,
                reason: null,
              })),
            )
          }
          try {
            await this.options.inspectRecognizedDocument({
              document,
              blocks,
              recognizeLineSlices,
              reportWarning: () => {},
            })
          } catch (error) {
            harness.errors.push(error instanceof Error ? error.message : String(error))
          }
        }

        return document
      }
    },
    PaddleOcrEngineError: class PaddleOcrEngineError extends Error {
      readonly code = 'recognition_failed'
    },
  }
})

/** Build a document whose diagnosis body is one block with the damaged line. */
function damagedDiagnosisDocument(): OCRDocument {
  return {
    imageWidth: 2480,
    imageHeight: 3508,
    text: [
      'Сведения о пациенте',
      'Заключительный клинический диагноз',
      'Основное заболевание: Фибриляция предсрдий',
    ].join('\n'),
    blocks: [
      {
        id: 'block-0',
        text: 'Сведения о пациенте',
        confidence: 90,
        bounds: { x: 220, y: 350, width: 420, height: 48 },
      },
      {
        id: 'block-1',
        text: 'Заключительный клинический диагноз',
        confidence: 90,
        bounds: { x: 220, y: 600, width: 900, height: 48 },
      },
      {
        id: 'block-2',
        text: 'Основное заболевание: Фибриляция предсрдий',
        confidence: 90,
        bounds: { x: 220, y: 700, width: 900, height: 34 },
      },
    ],
  }
}

/** Reset the shared stub state and script the given scenarios. */
function scenario(documents: ProbeScenario[]): void {
  harness.scenarios = documents
  harness.callIndex = 0
  harness.inspectorCalls = 0
  harness.readerCalls = 0
  harness.lastRequests = []
  harness.errors = []
}

/** One synthetic upload handed to `runProbe`. */
const upload = (id: string) => ({
  id,
  name: `${id}.png`,
  mimeType: 'image/png',
  width: 2480,
  height: 3508,
  blob: new Blob([]),
})

describe('detector probe T39.3 integration', () => {
  it('runs no extra inference for a strict diagnosis', async () => {
    scenario([
      { document: completeDischargeOCRDocument(), invokeInspector: true, reader: 'recognized' },
    ])

    const { documents } = await runProbe([upload('doc-strict')])
    const document = documents[0]

    expect(document?.status).toBe('completed')
    expect(document?.extractionResult?.atrialFibrillationType).toBe(
      'I48.0 Пароксизмальная фибрилляция предсердий',
    )
    expect(document?.diagnosisLineRetryProbe?.status).toBe('not-applicable')
    expect(document?.diagnosisLineRetryProbe?.reason).toBe('strict-value-present')
    expect(harness.readerCalls).toBe(0)
    expect(document?.diagnosisLineRetryProbe?.inferenceCount).toBe(0)
  })

  it('re-reads a bounded candidate-only line', async () => {
    scenario([
      { document: damagedDiagnosisDocument(), invokeInspector: true, reader: 'recognized' },
    ])

    const { documents } = await runProbe([upload('doc-candidate')])
    const document = documents[0]
    const retry = document?.diagnosisLineRetryProbe

    expect(document?.status).toBe('completed')
    expect(document?.diagnosisRecoveryProbe?.status).toBe('candidate-only')
    expect(retry?.schemaVersion).toBe(DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION)
    expect(retry?.status).toBe('completed')
    expect(retry?.selectedBlockId).toBe('block-2')
    expect(retry?.firstPassOutcome).toBe('no-term')
    expect(retry?.firstPassText).toContain('Фибриляция')
    expect(retry?.variants.map((variant) => variant.id)).toEqual([
      'full-line',
      'diagnosis-body',
      'code-prefix',
    ])
    expect(retry?.variants.find((variant) => variant.id === 'full-line')?.status).toBe('recognized')
    expect(retry?.inferenceCount).toBeGreaterThan(0)
    expect(retry?.inferenceCount).toBeLessThanOrEqual(3)
  })

  it('keeps the document completed when the slice reader throws', async () => {
    scenario([{ document: damagedDiagnosisDocument(), invokeInspector: true, reader: 'throw' }])

    const { documents } = await runProbe([upload('doc-crop-error')])
    const document = documents[0]

    expect(document?.status).toBe('completed')
    expect(document?.diagnosisLineRetryProbe?.status).toBe('error')
    expect(document?.diagnosisLineRetryProbe?.reason).toBe('error')
    expect(document?.diagnosisRecoveryProbe?.status).toBe('candidate-only')
  })

  it('states an explicit reason when the inspector never runs', async () => {
    scenario([
      { document: completeDischargeOCRDocument(), invokeInspector: false, reader: 'recognized' },
    ])

    const { documents } = await runProbe([upload('doc-no-inspector')])
    const document = documents[0]

    expect(document?.status).toBe('completed')
    expect(document?.diagnosisLineRetryProbe?.status).toBe('error')
    expect(document?.diagnosisLineRetryProbe?.reason).toBe(
      DETECTOR_PROBE_DIAGNOSIS_LINE_RETRY_UNAVAILABLE_REASON,
    )
    expect(harness.inspectorCalls).toBe(0)
  })

  it('keeps per-document state from leaking between documents', async () => {
    scenario([
      { document: damagedDiagnosisDocument(), invokeInspector: true, reader: 'recognized' },
      { document: completeDischargeOCRDocument(), invokeInspector: true, reader: 'recognized' },
    ])

    const { documents } = await runProbe([upload('doc-first'), upload('doc-second')])

    expect(documents).toHaveLength(2)
    expect(documents[0]?.diagnosisLineRetryProbe?.status).toBe('completed')
    // The second, strict document must carry its own refusal, not the first
    // document's completed reread.
    expect(documents[1]?.diagnosisLineRetryProbe?.status).toBe('not-applicable')
    expect(documents[1]?.diagnosisLineRetryProbe?.reason).toBe('strict-value-present')
    expect(documents[1]?.diagnosisLineRetryProbe?.selectedBlockId).toBeNull()
  })

  it('preserves the strict extraction and the T38 recovery record', async () => {
    scenario([
      { document: completeDischargeOCRDocument(), invokeInspector: true, reader: 'recognized' },
    ])

    const { documents } = await runProbe([upload('doc-preserve')])
    const document = documents[0]

    expect(document?.extractionResult?.atrialFibrillationType).toBe(
      'I48.0 Пароксизмальная фибрилляция предсердий',
    )
    expect(document?.diagnosisRecoveryProbe?.schemaVersion).toBe(1)
    expect(document?.diagnosticsText).toContain('[5]')
  })
})
