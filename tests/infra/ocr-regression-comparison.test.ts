import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { compareDocuments } from '../../scripts/ocr-regression/compare.mjs'

import {
  COMPARATIVE_REPORT_FILE_NAME,
  ComparisonReportError,
  buildComparativeReport,
  buildEngineMetrics,
  buildUnavailableEngineMetrics,
  formatComparativeTextReport,
  serializeComparativeReport,
  summarizePerformance,
  writeComparativeReport,
} from '../../scripts/ocr-regression/comparison.mjs'
import {
  DEFAULT_ENGINE_IDS,
  EngineListError,
  parseEngineList,
} from '../../scripts/ocr-regression/engines.mjs'
import {
  parseDiagnosticsDocuments,
  summarizeRawMetrics,
} from '../../scripts/ocr-regression/rawMetrics.mjs'

const FIELDS = [
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
]

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-regression-comparison-'))
  roots.push(root)
  return root
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

/**
 * Build a comparison result where each document lists the fields it mismatched.
 * The summary mirrors the shape produced by `compareDocuments`.
 */
const comparisonWith = (documents: { file: string; mismatchedFields: string[] }[]) => {
  const mismatches = documents.flatMap((document) =>
    document.mismatchedFields.map((field) => ({ file: document.file, field })),
  )
  const results = documents.map((document) => ({
    file: document.file,
    passed: document.mismatchedFields.length === 0,
    mismatchedFields: document.mismatchedFields,
  }))
  const failed = results.filter((document) => !document.passed).length
  const comparedFields = documents.length * FIELDS.length

  return {
    documents: results,
    summary: {
      historyMetrics: {
        documents: 0,
        cer: { distance: 0, referenceLength: 0, rate: null },
        wer: { distance: 0, referenceLength: 0, rate: null },
      },
      documents: documents.length,
      passed: documents.length - failed,
      failed,
      comparedFields,
      matchedFields: comparedFields - mismatches.length,
      mismatchedFields: mismatches.length,
      mismatches,
    },
  }
}

const artifacts = (runDirectory: string) => ({
  runDirectory,
  comparativeReport: join(runDirectory, COMPARATIVE_REPORT_FILE_NAME),
  engines: {},
  detailedReport: null,
})

describe('scripts/ocr-regression/engines.mjs', () => {
  it('falls back to the single default engine when nothing is configured', () => {
    expect(parseEngineList(undefined)).toEqual([...DEFAULT_ENGINE_IDS])
    expect(parseEngineList('   ')).toEqual([...DEFAULT_ENGINE_IDS])
  })

  it('parses a comma-separated list and preserves order', () => {
    expect(parseEngineList('paddleocr,tesseract')).toEqual(['paddleocr', 'tesseract'])
  })

  it('accepts whitespace separators and drops duplicates', () => {
    expect(parseEngineList('tesseract  paddleocr,tesseract')).toEqual(['tesseract', 'paddleocr'])
  })

  it('rejects an identifier with an invalid character', () => {
    expect(() => parseEngineList('tesseract;rm -rf')).toThrow(EngineListError)
  })

  it('rejects a list that only contains separators', () => {
    expect(() => parseEngineList(', ,')).toThrow(EngineListError)
  })
})

describe('scripts/ocr-regression/comparison.mjs performance', () => {
  it('returns null when performance was not measured', () => {
    expect(summarizePerformance(null)).toBeNull()
    expect(summarizePerformance(undefined)).toBeNull()
  })

  it('summarizes per-image durations and keeps the raw figures', () => {
    const summary = summarizePerformance({
      initializationMs: 1200,
      totalProcessingMs: 9000,
      peakMemoryBytes: 1_048_576,
      perImageDurations: [1000, 3000, 2000],
    })

    expect(summary).toEqual({
      initializationMs: 1200,
      totalProcessingMs: 9000,
      peakMemoryBytes: 1_048_576,
      perImageMs: { count: 3, min: 1000, max: 3000, mean: 2000, median: 2000 },
    })
  })

  it('tolerates missing and non-finite figures', () => {
    const summary = summarizePerformance({ perImageDurations: [Number.NaN, -5] })
    expect(summary).toEqual({
      initializationMs: null,
      totalProcessingMs: null,
      peakMemoryBytes: null,
      perImageMs: null,
    })
  })
})

describe('scripts/ocr-regression/comparison.mjs engine metrics', () => {
  it('computes the per-field accuracy of an engine', () => {
    const metrics = buildEngineMetrics({
      engineId: 'tesseract',
      comparison: comparisonWith([
        { file: 'a.jpg', mismatchedFields: [] },
        { file: 'b.jpg', mismatchedFields: ['ФИО'] },
      ]),
      performance: { perImageDurations: [10, 20] },
    })

    expect(metrics.available).toBe(true)
    expect(metrics.documents).toEqual({ total: 2, passed: 1, failed: 1 })
    expect(metrics.fields?.find((field) => field.field === 'ФИО')).toMatchObject({
      compared: 2,
      matched: 1,
      mismatched: 1,
      accuracy: 0.5,
    })
    expect(metrics.fields?.find((field) => field.field === 'История болезни')?.accuracy).toBe(1)
    expect(metrics.performance?.perImageMs?.count).toBe(2)
  })

  it('reports a null accuracy when nothing was compared', () => {
    const metrics = buildEngineMetrics({
      engineId: 'tesseract',
      comparison: comparisonWith([]),
    })
    expect(metrics.fields?.every((field) => field.accuracy === null)).toBe(true)
  })

  it('marks an unavailable engine explicitly', () => {
    const metrics = buildUnavailableEngineMetrics({
      engineId: 'paddleocr',
      error: { code: 'engine_unavailable', message: 'Движок недоступен' },
    })
    expect(metrics.available).toBe(false)
    expect(metrics.error).toEqual({ code: 'engine_unavailable', message: 'Движок недоступен' })
    expect(metrics.fields).toBeNull()
  })
})

describe('scripts/ocr-regression/comparison.mjs comparative report', () => {
  const startedAt = new Date('2026-01-02T03:04:05.000Z')
  const finishedAt = new Date('2026-01-02T03:06:07.000Z')

  const report = () =>
    buildComparativeReport({
      startedAt,
      finishedAt,
      appVersion: '1.2.3',
      engines: [
        buildEngineMetrics({
          engineId: 'tesseract',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
          performance: { initializationMs: 500, perImageDurations: [1000], peakMemoryBytes: 100 },
        }),
        buildEngineMetrics({
          engineId: 'paddleocr',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
          performance: { initializationMs: 900, perImageDurations: [2000], peakMemoryBytes: 200 },
        }),
      ],
      artifacts: artifacts('/reports/run-1'),
    })

  it('compares every field and names a single leader', () => {
    const built = report()
    const nameField = built.fieldComparison.find((field) => field.field === 'ФИО')
    expect(nameField?.leaders).toEqual(['paddleocr'])
    expect(nameField?.byEngine).toEqual({ tesseract: 0, paddleocr: 1 })
  })

  it('never claims a leader on a tie', () => {
    const built = buildComparativeReport({
      startedAt,
      finishedAt,
      engines: [
        buildEngineMetrics({
          engineId: 'tesseract',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
        }),
        buildEngineMetrics({
          engineId: 'paddleocr',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
        }),
      ],
      artifacts: artifacts('/reports/run-1'),
    })

    expect(built.fieldComparison.every((field) => field.leaders.length === 0)).toBe(true)
  })

  it('records the application version and artifacts', () => {
    const built = report()
    expect(built.appVersion).toBe('1.2.3')
    expect(built.startedAt).toBe('2026-01-02T03:04:05.000Z')
    expect(built.finishedAt).toBe('2026-01-02T03:06:07.000Z')
    expect(built.artifacts.comparativeReport).toBe(
      join('/reports/run-1', COMPARATIVE_REPORT_FILE_NAME),
    )
  })

  it('recommends the dominant engine as the primary one', () => {
    const built = report()
    expect(built.conclusions.some((line) => line.includes('paddleocr'))).toBe(true)
    expect(
      built.recommendations.some((line) => line.includes('paddleocr') && line.includes('основной')),
    ).toBe(true)
  })

  it('falls back to performance when accuracy is tied', () => {
    const built = buildComparativeReport({
      startedAt,
      finishedAt,
      engines: [
        buildEngineMetrics({
          engineId: 'tesseract',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
          performance: { initializationMs: 100, perImageDurations: [100], peakMemoryBytes: 100 },
        }),
        buildEngineMetrics({
          engineId: 'paddleocr',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
          performance: { initializationMs: 900, perImageDurations: [900], peakMemoryBytes: 900 },
        }),
      ],
      artifacts: artifacts('/reports/run-1'),
    })

    expect(built.performanceComparison.fastestInitialization).toBe('tesseract')
    expect(built.performanceComparison.fastestImage).toBe('tesseract')
    expect(built.performanceComparison.lowestMemory).toBe('tesseract')
    expect(
      built.recommendations.some(
        (line) => line.includes('tesseract') && line.includes('производительн'),
      ),
    ).toBe(true)
  })

  it('marks an unavailable engine without claiming it matched', () => {
    const built = buildComparativeReport({
      startedAt,
      finishedAt,
      engines: [
        buildEngineMetrics({
          engineId: 'tesseract',
          comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
        }),
        buildUnavailableEngineMetrics({
          engineId: 'paddleocr',
          error: { code: 'engine_unavailable', message: 'Движок недоступен' },
        }),
      ],
      artifacts: artifacts('/reports/run-1'),
    })

    expect(built.engines[1]?.available).toBe(false)
    expect(
      built.conclusions.some((line) => line.includes('paddleocr') && line.includes('недоступен')),
    ).toBe(true)
    expect(
      built.recommendations.some(
        (line) => line.includes('paddleocr') && line.includes('доступность'),
      ),
    ).toBe(true)
  })

  it('recommends caution when no engine could be exercised', () => {
    const built = buildComparativeReport({
      startedAt,
      finishedAt,
      engines: [
        buildUnavailableEngineMetrics({
          engineId: 'tesseract',
          error: { code: 'app_unreachable', message: 'Нет соединения' },
        }),
      ],
      artifacts: artifacts('/reports/run-1'),
    })

    expect(built.recommendations.some((line) => line.includes('Ни один движок'))).toBe(true)
  })

  it('serializes to valid JSON without recognised values', () => {
    const built = report()
    const parsed = JSON.parse(serializeComparativeReport(built)) as typeof built
    expect(parsed.engines).toHaveLength(2)
    expect(serializeComparativeReport(built)).not.toContain('Иванов')
  })

  it('formats a text report that names engines and fields without values', () => {
    const text = formatComparativeTextReport(report())
    expect(text).toContain('OCR REGRESSION TESTS (COMPARATIVE)')
    expect(text).toContain('tesseract:')
    expect(text).toContain('paddleocr:')
    expect(text).toContain('ФИО')
    expect(text).toContain('Рекомендации:')
    expect(text).not.toContain('Иванов')
  })

  it('writes the comparative report and reports a write failure', () => {
    const root = createRoot()
    const path = join(root, COMPARATIVE_REPORT_FILE_NAME)
    const built = report()

    expect(writeComparativeReport(path, built)).toBe(path)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(built)

    expect(() => writeComparativeReport(join(root, 'missing', 'report.json'), built)).toThrow(
      ComparisonReportError,
    )
  })
})

describe('scripts/ocr-regression/rawMetrics.mjs', () => {
  const diagnostics = [
    'OCR DIAGNOSTICS',
    'Application version: 1.2.3',
    '',
    '==================================================',
    'FILE: a.jpg',
    '==================================================',
    '',
    '[1] OCR RESULT',
    '',
    'Full text: hello world',
    'second line',
    '',
    'Recognized blocks:',
    'Block 1:',
    '  Text: hello world',
    '  Bounding box: x=0, y=0, width=10, height=10',
    '  Confidence: 90',
    'Block 2:',
    '  Text: second line',
    '  Confidence: —',
    '',
    '[2] LAYOUT ANALYSIS',
    '',
    'Resulting lines (fed to the structure analyzer):',
    'Line 1 (order 0): hello world',
    '  Bounding box: x=0, y=0, width=10, height=10',
    'Line 2 (order 1): second line',
    '  Bounding box: x=0, y=20, width=10, height=10',
    '',
    '==================================================',
    'FILE: b.jpg',
    '==================================================',
    '',
    '[1] OCR RESULT',
    '',
    'Full text: hi',
    '',
    'Recognized blocks:',
    'Block 1:',
    '  Confidence: 80',
    '',
    '[2] LAYOUT ANALYSIS',
    '',
    'Line 1 (order 2): hi',
    'Line 2 (order 1): out of order',
    '',
  ].join('\n')

  it('parses per-document aggregates', () => {
    const documents = parseDiagnosticsDocuments(diagnostics)
    expect(documents).toHaveLength(2)
    expect(documents[0]?.fileName).toBe('a.jpg')
    expect(documents[0]?.blocks.total).toBe(2)
    expect(documents[0]?.blocks.withBounds).toBe(1)
    expect(documents[0]?.blocks.confidences).toEqual([90])
    expect(documents[0]?.layoutLines.total).toBe(2)
    expect(documents[0]?.layoutLines.orders).toEqual([0, 1])
    expect(documents[0]?.characters).toBeGreaterThan(0)
  })

  it('summarizes coverage, confidence and reading order', () => {
    const summary = summarizeRawMetrics(parseDiagnosticsDocuments(diagnostics))
    expect(summary.documents).toBe(2)
    expect(summary.blocks.total).toBe(3)
    expect(summary.blocks.withBounds).toBe(1)
    expect(summary.blocks.confidence.count).toBe(2)
    expect(summary.blocks.confidence.mean).toBe(85)
    expect(summary.layoutLines.total).toBe(4)
    expect(summary.layoutLines.withBounds).toBe(2)
    expect(summary.layoutLines.orderedRatio).toBe(0.5)
  })

  it('tolerates a report without any documents', () => {
    const summary = summarizeRawMetrics(parseDiagnosticsDocuments('OCR DIAGNOSTICS\n'))
    expect(summary.documents).toBe(0)
    expect(summary.characters.mean).toBeNull()
    expect(summary.blocks.boundsRatio).toBeNull()
    expect(summary.layoutLines.orderedRatio).toBeNull()
  })
})

it('keeps CER and WER separate for each engine without changing strict accuracy', () => {
  const expected = [{ file: 'synthetic.jpg', values: { 'История болезни': 'тест 12' } }]
  const first = buildEngineMetrics({
    engineId: 'tesseract',
    comparison: compareDocuments(expected, [{ 'История болезни': 'тест 13' }]),
  })
  const second = buildEngineMetrics({
    engineId: 'paddleocr',
    comparison: compareDocuments(expected, [{ 'История болезни': '' }]),
  })
  const report = buildComparativeReport({
    startedAt: new Date(0),
    finishedAt: new Date(1),
    appVersion: 'test',
    engines: [first, second],
    artifacts: artifacts(createRoot()),
  })
  expect(report.engines.map((engine) => engine.historyMetrics?.cer.rate)).toEqual([1 / 7, 1])
  expect(report.engines.map((engine) => engine.historyMetrics?.wer.rate)).toEqual([0.5, 1])
  expect(report.engines.map((engine) => engine.documents?.failed)).toEqual([1, 1])
  expect(formatComparativeTextReport(report)).toContain('History CER: 7/7 = 100.00%')
  expect(serializeComparativeReport(report)).not.toContain('тест 12')
})
