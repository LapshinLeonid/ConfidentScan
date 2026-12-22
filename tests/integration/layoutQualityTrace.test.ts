import { describe, expect, it } from 'vitest'
import {
  analyzeDocumentLayout,
  analyzeDocumentSections,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import { analyzeOCRLayout } from '@/application/services/DocumentLayoutService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { OCRDocument, TextBlock } from '@/domain/ocr/OCRDocument.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'

type Located = TextBlock & { readonly bounds: TextBounds }

function row(id: string, text: string, x: number, y: number, width: number): Located {
  return { id, text, confidence: 95, bounds: { x, y, width, height: 16 } }
}

const history = [
  'Плановое поступление. Осмотр в 06:30.',
  'Доза препарата 5 мг.',
  'Состояние стабильное.',
]

function fixture(): Located[] {
  return [
    row('patient', 'Сведения о пациенте', 200, 90, 200),
    row('name', 'Фамилия, имя, отчество: Тестов Тест Тестович', 200, 120, 610),
    row('days', 'Количество дней нахождения в медицинской организации: 1', 200, 150, 600),
    row('diagnosis', 'Заключительный клинический диагноз', 200, 180, 300),
    row('diagnosis-body', '48 2 Персистирующая форма фибрилляции предсердий', 200, 210, 610),
    row('history', 'Анамнез заболевания', 200, 260, 200),
    row('h1', history[0]!, 200, 290, 570),
    row('h2', history[1]!, 200, 315, 240),
    row('h3', history[2]!, 200, 345, 420),
  ]
}

function side(): Located[] {
  return Array.from({ length: 6 }, (_, index) =>
    row(`side-${index}`, 'Элемент списка', 25, 110 + index * 40, 90),
  )
}

function transform(
  block: Located,
  scale: number,
  xOffset: number,
  yOffset: number,
  slope: number,
): Located {
  const { x, y, width, height } = block.bounds
  const center = y + height / 2 + slope * (x + width / 2 - 200)
  const boxHeight = height + Math.abs(slope) * width
  return {
    ...block,
    bounds: {
      x: xOffset + scale * x,
      y: yOffset + scale * (center - boxHeight / 2),
      width: width * scale,
      height: boxHeight * scale,
    },
    ...(slope === 0
      ? {}
      : {
          rotation: { angle: Math.atan(slope), length: width * scale, thickness: height * scale },
        }),
  }
}

function documentFrom(
  blocks: readonly Located[],
  width: number,
  height: number,
  native = false,
): Document {
  const text = blocks.map((block) => block.text).join('\n')
  const nativeLines = blocks.map((block, order) => ({ ...block, confidence: 95, order }))
  const page = { id: 'page', text, confidence: 95, order: 0, bounds: { x: 0, y: 0, width, height } }
  const ocrDocument: OCRDocument = {
    blocks,
    text,
    imageWidth: width,
    imageHeight: height,
    ...(native
      ? {
          nativeStructure: {
            blocks: [{ ...page, paragraphs: [{ ...page, id: 'paragraph', lines: nativeLines }] }],
          },
        }
      : {}),
  }
  return {
    id: 'synthetic',
    status: 'completed',
    ocrDocument,
    image: {
      id: 'synthetic-image',
      name: 'synthetic.png',
      blob: new Blob(),
      width,
      height,
      mimeType: 'image/png',
    },
  }
}

function run(document: Document, mode: LayoutMode) {
  const sections = analyzeDocumentSections(document, mode)
  const { result: extractionResult, snapshot: extractionSnapshot } = extractDocumentFields(
    document,
    sections,
    mode,
  )
  const analyzed = { ...document, sections, extractionResult, extractionSnapshot }
  const job: ProcessingJob = {
    id: 'test',
    status: 'completed',
    layoutMode: mode,
    documents: [analyzed],
    results: [
      { documentId: document.id, status: 'completed', extractionResult, extractionSnapshot },
    ],
  }
  const service = new DiagnosticsService()
  const diagnostic = service.buildReport(job).documents[0]!
  const values = toExtractionValues(extractionResult)
  for (const field of diagnostic.fields) {
    const value = values[field.key]
    expect(field.value).toBe(value === null ? null : String(value))
  }
  expect(diagnostic.layout?.lines).toBe(analyzeDocumentLayout(document, mode)?.lines)
  expect(analyzeDocumentLayout(document, mode)).toBe(analyzeOCRLayout(document.ocrDocument, mode))
  return { extractionResult, diagnostic, text: service.toTextFromJob(job) }
}

describe('T28 synthetic structure, fields and diagnostic trace', () => {
  it('preserves the full values and reading order across scale, margins and tilt while excluding a confirmed side list', () => {
    const base = run(documentFrom(fixture(), 1000, 600), 'geometric')
    const baseValues = toExtractionValues(base.extractionResult)
    expect(baseValues).toMatchObject({
      fullName: 'Тестов Тест Тестович',
      inpatientDays: 1,
      atrialFibrillationType: '48 2 Персистирующая форма фибрилляции предсердий',
    })
    expect(baseValues.medicalHistory).toContain(history[0])
    expect(baseValues.medicalHistory).toContain(history[1])

    for (const [scale, x, y, slope] of [
      [1, 0, 0, 0],
      [2, 100, 130, 0.025],
      [0.8, 50, 60, -0.025],
    ] as const) {
      const blocks = [...fixture(), ...side()].map((block) => transform(block, scale, x, y, slope))
      const result = run(
        documentFrom(blocks, scale * 1000 + 2 * x, scale * 600 + 2 * y),
        'geometric',
      )
      expect({
        ...toExtractionValues(result.extractionResult),
        medicalHistory: toExtractionValues(result.extractionResult).medicalHistory?.replace(
          /\s+/gu,
          ' ',
        ),
      }).toEqual({
        ...baseValues,
        medicalHistory: baseValues.medicalHistory?.replace(/\s+/gu, ' '),
      })
      expect(result.diagnostic.layout?.readingOrderText).toBe(
        base.diagnostic.layout?.readingOrderText,
      )
      expect(result.diagnostic.layout?.regionSelection?.sidebar).toBe('excluded')
      expect(result.diagnostic.layout?.decisionTrace).toMatchObject({
        rawBlockCount: blocks.length,
        effectiveBlockCount: fixture().length,
        bottomBoundarySource: 'none',
      })
      expect(
        result.diagnostic.sections.find((section) => section.type === 'medicalHistory')?.provenance,
      ).toEqual({ headingBlockIds: ['history'], bodyBlockIds: ['h1', 'h2', 'h3'] })
      expect(result.text).toContain('Heading block IDs: history')
      expect(result.text).toContain('Rejected block: side-0 (sidebar)')
      expect(result.text).toContain('Outcome: extracted')
    }
  })

  it('shares the cached native layout, and reports geometric fallback without guessing a missing code', () => {
    const native = run(documentFrom(fixture(), 1000, 600, true), 'tesseract')
    const fallback = run(documentFrom(fixture(), 1000, 600), 'tesseract')
    expect(native.extractionResult).toEqual(fallback.extractionResult)
    expect(native.diagnostic.layout?.decisionTrace?.flow.source).toBe('native')
    expect(fallback.diagnostic.layout?.fallback).toBe(true)
    expect(fallback.diagnostic.layout?.decisionTrace?.flow.source).toBe('row-major')
    expect(toExtractionValues(fallback.extractionResult).atrialFibrillationType).not.toMatch(
      /^I48/u,
    )
  })

  it('reports the actual rejection for close overlapping blocks without merging them', () => {
    const blocks = [
      row('a', 'Первая строка', 200, 120, 500),
      row('b', 'Вторая строка', 200, 126, 500),
    ]
    const result = run(documentFrom(blocks, 1000, 600), 'geometric')
    const trace = result.diagnostic.layout?.decisionTrace
    expect(trace?.separatedPairs).toContainEqual(
      expect.objectContaining({
        blockId: 'b',
        draftBlockIds: ['a'],
        reason: 'horizontal-overlap',
        blockCenterY: 134,
        draftCenterY: 128,
        verticalLimit: 8,
      }),
    )
    expect(result.diagnostic.layout?.lines).toHaveLength(2)
  })
})
