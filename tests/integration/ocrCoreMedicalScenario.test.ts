import { describe, expect, it } from 'vitest'

import {
  OCROrchestrator as NeutralOCROrchestrator,
  OCRWorkerRuntime,
  defaultOCRPreprocessingDiagnosticsBuilder,
  mapPaddleOcrResultToOCRDocument,
  type OCREngine,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
  type PaddleOcrTextLine,
} from '@confidentscan/ocr-core'

import {
  analyzeDocumentSections,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import { OCROrchestrator } from '@/application/services/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { MedicalOCRDocument } from '@/domain/ocr/OCRDocument.ts'
import { buildPreprocessingDiagnostics } from '@/infrastructure/ocr/ocrPreprocessingDiagnostics.ts'
import { enrichMedicalPaddleOcrBlock } from '@/infrastructure/ocr/medicalPaddleOcrEnrichment.ts'
import { PaddleOcrEngine } from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import { TesseractEngine } from '@/infrastructure/ocr/TesseractEngine.ts'
import { createOCREngine } from '@/infrastructure/workers/ocrEngineFactories.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  COMPLETE_DISCHARGE_LINES,
  completeDischargeOCRDocument,
  nativeStructureFromFixtureLines,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * Integration coverage for the Medical Parser scenario on top of the neutral
 * OCR Core.
 *
 * The neutral engine and mapping produce a subject-free result; the Medical
 * Parser attaches its two subject-specific observations (the bottom interface
 * panel on the preprocessing description and the diagnosis-prefix retry on a
 * block) through the package extension points. The composition root must build
 * the Medical Parser engines, which default those observations, without the
 * neutral package knowing about them.
 */

/** A recognized line carrying the medical prefix-retry evidence. */
const MEDICAL_LINE: PaddleOcrTextLine = {
  text: '48',
  box: { x: 10, y: 20, width: 100, height: 20, score: 1 },
  confidence: 0.9,
  additionalRecognition: {
    prefixRetry: { status: 'rejected', confirmedCode: null, crops: [] },
  },
}

describe('Medical Parser scenario on the neutral OCR core', () => {
  it('builds the Medical Parser engine adapters from the composition root', async () => {
    await expect(createOCREngine('tesseract')).resolves.toBeInstanceOf(TesseractEngine)
    await expect(createOCREngine('paddleocr')).resolves.toBeInstanceOf(PaddleOcrEngine)
  })

  it('attaches the medical bottom interface panel on top of the neutral description', () => {
    const neutral = defaultOCRPreprocessingDiagnosticsBuilder(null, { enabled: false })
    const medical = buildPreprocessingDiagnostics(null, { enabled: false })

    expect(neutral).not.toHaveProperty('bottomInterfaceBand')
    expect(medical).toMatchObject({
      applied: false,
      bottomInterfaceBand: { status: 'unavailable', band: null, reason: 'preprocessing disabled' },
    })
  })

  it('enriches a neutral block with the medical prefix-retry evidence', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [MEDICAL_LINE],
      { width: 500, height: 700 },
      true,
      enrichMedicalPaddleOcrBlock,
    )

    const block = document.blocks[0] as { prefixRetry?: unknown } | undefined
    expect(block?.prefixRetry).toEqual({
      status: 'rejected',
      confirmedCode: null,
      crops: [],
    })
  })

  it('keeps the medical skip reason next to the untouched raw block', () => {
    const skipped: PaddleOcrTextLine = {
      text: '48',
      box: { x: 10, y: 20, width: 100, height: 20, score: 1 },
      confidence: 0.9,
      additionalRecognition: { prefixRetrySkippedReason: 'the block is rotated' },
    }

    const document = mapPaddleOcrResultToOCRDocument(
      [skipped],
      { width: 500, height: 700 },
      true,
      enrichMedicalPaddleOcrBlock,
    )

    expect(document.blocks[0]).toMatchObject({
      id: 'block-0',
      text: '48',
      confidence: 90,
      bounds: { x: 10, y: 20, width: 100, height: 20 },
      prefixRetrySkippedReason: 'the block is rotated',
    })
  })
})

/** Build an A4 image source matching the discharge fixture dimensions. */
function imageSource(id: string): ImageSource {
  return {
    id: `img-${id}`,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: A4_WIDTH_300DPI,
    height: A4_HEIGHT_300DPI,
    mimeType: 'image/png',
  }
}

/** Build an uploaded document with the given identifier. */
function makeDocument(id: string): Document {
  return { id, image: imageSource(id), status: 'uploaded' }
}

/**
 * Build a fully enriched medical recognition result.
 *
 * The document carries the real discharge fixture text and geometry plus every
 * medical-only observation: the prefix-retry evidence and the skip reason on
 * two blocks, the bottom interface band on the preprocessing description, the
 * native Tesseract hierarchy and the technical preprocessing diagnostics. The
 * end-to-end test proves that none of it is lost on the way from the worker
 * result, through the neutral session and the application adapter, to the
 * extracted fields.
 */
function medicalOCRDocument(): MedicalOCRDocument {
  const base = completeDischargeOCRDocument()
  const blocks = base.blocks.map((block, index) => {
    if (index === 0) {
      return {
        ...block,
        prefixRetry: {
          status: 'rejected' as const,
          reason: 'crops disagree',
          firstAnchorWord: 'Пароксизмальная',
          secondAnchorWord: 'фибрилляция',
          confirmedCode: null,
          crops: [],
        },
      }
    }
    if (index === 1) {
      return { ...block, prefixRetrySkippedReason: 'the block is rotated' }
    }
    return block
  })

  const preprocessing = {
    ...buildPreprocessingDiagnostics(null, { enabled: false }),
    bottomInterfaceBand: {
      status: 'detected' as const,
      band: {
        rasterWidth: A4_WIDTH_300DPI,
        rasterHeight: A4_HEIGHT_300DPI,
        xFrom: 0,
        xTo: A4_WIDTH_300DPI,
        intercept: A4_HEIGHT_300DPI - 120,
        slope: 0,
        sampleCount: 32,
        medianResidual: 1,
        maxResidual: 3,
        upperMedian: 220,
        lowerMedian: 40,
      },
      reason: null,
    },
  }

  return {
    ...base,
    blocks,
    preprocessing,
    nativeStructure: nativeStructureFromFixtureLines(COMPLETE_DISCHARGE_LINES),
  }
}

/**
 * Wire a real worker runtime to an engine that returns the given result.
 *
 * The returned object behaves like a `Worker` from the orchestrator's point of
 * view, so the recognition travels the real worker protocol and the real
 * neutral session before the application adapter maps it back.
 */
function createMedicalWorker(document: MedicalOCRDocument): {
  worker: Worker
  requests: OCRWorkerRequest[]
} {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const requests: OCRWorkerRequest[] = []
  let tail: Promise<void> = Promise.resolve()

  const engine: OCREngine = {
    initialize: () => Promise.resolve(),
    recognize: () => Promise.resolve(document),
    terminate: () => Promise.resolve(),
  }

  const runtime = new OCRWorkerRuntime(
    {
      postMessage: (response: OCRWorkerResponse) => {
        for (const listener of [...(listeners.get('message') ?? [])]) {
          listener({ data: response })
        }
      },
    },
    () => engine,
  )

  const worker = {
    postMessage: (message: unknown) => {
      const request = message as OCRWorkerRequest
      requests.push(request)
      tail = tail.then(() => runtime.handleMessage(request)).catch(() => undefined)
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      const set = listeners.get(type) ?? new Set<(event: unknown) => void>()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener)
    },
  } as unknown as Worker

  return { worker, requests }
}

describe('Medical Parser end-to-end on the neutral orchestration', () => {
  it('carries every medical observation through the session and the adapter', async () => {
    const expected = medicalOCRDocument()
    const { worker } = createMedicalWorker(expected)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker }),
    })

    const [recognized] = await orchestrator.processDocuments([makeDocument('m')])

    expect(recognized?.status).toBe('completed')
    const document = recognized?.ocrDocument
    expect(document).toBeDefined()
    if (!document) {
      throw new Error('the document was not recognized')
    }

    // The raw recognition, the coordinates and the confidence are untouched.
    expect(document.text).toBe(expected.text)
    expect(document.imageWidth).toBe(A4_WIDTH_300DPI)
    expect(document.imageHeight).toBe(A4_HEIGHT_300DPI)
    expect(document.blocks[0]).toMatchObject({
      text: expected.blocks[0]?.text,
      confidence: expected.blocks[0]?.confidence,
      bounds: expected.blocks[0]?.bounds,
    })

    // The medical-only observations survive the round trip.
    expect(document.blocks[0]?.prefixRetry).toEqual(expected.blocks[0]?.prefixRetry)
    expect(document.blocks[1]?.prefixRetrySkippedReason).toBe('the block is rotated')
    expect(document.preprocessing?.bottomInterfaceBand?.status).toBe('detected')
    expect(document.preprocessing?.steps).toEqual(expected.preprocessing?.steps)
    expect(document.nativeStructure).toEqual(expected.nativeStructure)

    // The recognized document feeds the real structural and field extraction.
    const sections = analyzeDocumentSections(recognized)
    const fields = toExtractionValues(extractDocumentFields(recognized, sections).result)

    expect(sections.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])
    expect(fields.fullName).toBe('Иванов Иван Иванович')
    expect(fields.inpatientDays).toBe(45)
    expect(fields.atrialFibrillationType).toBeTruthy()
    expect(fields.medicalHistory).toBeTruthy()
  })
})
