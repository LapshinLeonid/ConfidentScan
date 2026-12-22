import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { compareDocuments, type HistoryMetrics } from '../../scripts/ocr-regression/compare.mjs'

import {
  DETAILED_REPORT_FILE_NAME,
  JSON_REPORT_FILE_NAME,
  ReportStageError,
  buildDetailedReport,
  buildJsonReport,
  exitCodeForReportError,
  formatTextReport,
  serializeJsonReport,
  writeDetailedReport,
  writeJsonReport,
} from '../../scripts/ocr-regression/report.mjs'

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-regression-report-'))
  roots.push(root)
  return root
}

const codeOf = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    if (error instanceof ReportStageError) {
      return error.code
    }
    throw error
  }
  throw new Error('expected the action to throw')
}

interface ComparisonLike {
  documents: { file: string; passed: boolean; mismatchedFields: string[] }[]
  summary: {
    historyMetrics: HistoryMetrics
    documents: number
    passed: number
    failed: number
    comparedFields: number
    matchedFields: number
    mismatchedFields: number
    mismatches: { file: string; field: string }[]
  }
}

const comparisonWith = (
  results: { file: string; mismatchedFields: string[] }[],
  comparedFields = 4,
): ComparisonLike => {
  const documents = results.map((result) => ({
    file: result.file,
    passed: result.mismatchedFields.length === 0,
    mismatchedFields: result.mismatchedFields,
  }))
  const mismatches = results.flatMap((result) =>
    result.mismatchedFields.map((field) => ({ file: result.file, field })),
  )
  const failed = documents.filter((document) => !document.passed).length

  return {
    documents,
    summary: {
      historyMetrics: {
        documents: 0,
        cer: { distance: 0, referenceLength: 0, rate: null },
        wer: { distance: 0, referenceLength: 0, rate: null },
      },
      documents: documents.length,
      passed: documents.length - failed,
      failed,
      comparedFields: documents.length * comparedFields,
      matchedFields: documents.length * comparedFields - mismatches.length,
      mismatchedFields: mismatches.length,
      mismatches,
    },
  }
}

const artifacts = (runDirectory: string) => ({
  runDirectory,
  actualWorkbook: join(runDirectory, 'actual-20260102-030405.xlsx'),
  jsonReport: join(runDirectory, JSON_REPORT_FILE_NAME),
  detailedReport: null,
})

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('scripts/ocr-regression/report.mjs JSON report', () => {
  it('builds every required field of the report', () => {
    const runDirectory = '/reports/run-20260102-030405'
    const report = buildJsonReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:06:07.000Z'),
      appVersion: '1.2.3',
      comparison: comparisonWith([
        { file: 'a.jpg', mismatchedFields: [] },
        { file: 'b.jpg', mismatchedFields: ['ФИО'] },
      ]),
      artifacts: artifacts(runDirectory),
    })

    expect(report.startedAt).toBe('2026-01-02T03:04:05.000Z')
    expect(report.finishedAt).toBe('2026-01-02T03:06:07.000Z')
    expect(report.appVersion).toBe('1.2.3')
    expect(report.documents).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      results: [
        { file: 'a.jpg', passed: true, mismatchedFields: [] },
        { file: 'b.jpg', passed: false, mismatchedFields: ['ФИО'] },
      ],
    })
    expect(report.fields).toEqual({ compared: 8, matched: 7, mismatched: 1 })
    expect(report.mismatches).toEqual([{ file: 'b.jpg', field: 'ФИО' }])
    expect(report.artifacts).toEqual(artifacts(runDirectory))
  })

  it('records a missing application build version as null', () => {
    const report = buildJsonReport({
      startedAt: new Date(),
      finishedAt: new Date(),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
      artifacts: artifacts('/reports/run-1'),
    })
    expect(report.appVersion).toBeNull()
  })

  it('serializes to valid JSON and preserves special file and field names', () => {
    const file = 'a"b\\c\nd\u00e9.jpg'
    const field = 'ФИО "quoted" \\ backslash'
    const report = buildJsonReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:04:05.000Z'),
      appVersion: null,
      comparison: comparisonWith([{ file, mismatchedFields: [field] }]),
      artifacts: artifacts('/reports/run-1'),
    })

    const serialized = serializeJsonReport(report)
    const parsed = JSON.parse(serialized) as typeof report

    expect(parsed.documents.results[0]?.file).toBe(file)
    expect(parsed.mismatches[0]).toEqual({ file, field })
  })
})

describe('scripts/ocr-regression/report.mjs text report', () => {
  it('names every document and mismatched field without their values', () => {
    const report = buildJsonReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:04:05.000Z'),
      appVersion: null,
      comparison: comparisonWith([
        { file: 'discharge-001.jpg', mismatchedFields: [] },
        { file: 'discharge-002.jpg', mismatchedFields: ['ФИО'] },
      ]),
      artifacts: artifacts('/reports/run-1'),
    })

    const text = formatTextReport(report)

    expect(text).toContain('OCR REGRESSION TESTS')
    expect(text).toContain('Documents: 2')
    expect(text).toContain('Passed:    1')
    expect(text).toContain('Failed:    1')
    expect(text).toContain('discharge-001.jpg [PASS]')
    expect(text).toContain('discharge-002.jpg [FAIL]')
    expect(text).toContain('Field: ФИО')
    expect(text).toContain('Result: FAILED')
    expect(text).toContain('Exit code: 1')
  })

  it('marks a fully matching run as passed', () => {
    const report = buildJsonReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:04:05.000Z'),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
      artifacts: artifacts('/reports/run-1'),
    })
    const text = formatTextReport(report)
    expect(text).toContain('Result: PASSED')
    expect(text).toContain('Exit code: 0')
  })
})

describe('scripts/ocr-regression/report.mjs writing', () => {
  it('writes the JSON report into the run directory', () => {
    const root = createRoot()
    const path = join(root, JSON_REPORT_FILE_NAME)
    const report = buildJsonReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:04:05.000Z'),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
      artifacts: artifacts(root),
    })

    expect(writeJsonReport(path, report)).toBe(path)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(report)
  })

  it('reports a JSON report that cannot be written', () => {
    const root = createRoot()
    const path = join(root, 'missing-dir', JSON_REPORT_FILE_NAME)
    const report = buildJsonReport({
      startedAt: new Date(),
      finishedAt: new Date(),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: [] }]),
      artifacts: artifacts(root),
    })

    expect(codeOf(() => writeJsonReport(path, report))).toBe('json_report_write_failed')
  })
})

describe('scripts/ocr-regression/report.mjs detailed report', () => {
  const expectedRows = [
    {
      rowNumber: 2,
      file: 'a.jpg',
      values: { ФИО: 'Иванов Иван', 'Количество дней в стационаре': 7 },
    },
  ]
  const actualRows = [{ ФИО: 'Петров Пётр', 'Количество дней в стационаре': 1 }]

  it('collects the expected and actual values of every mismatch', () => {
    const comparison = comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }])
    const detailed = buildDetailedReport({
      startedAt: new Date('2026-01-02T03:04:05.000Z'),
      finishedAt: new Date('2026-01-02T03:04:05.000Z'),
      appVersion: '1.2.3',
      comparison,
      expectedRows,
      actualRows,
    })

    expect(detailed.documents).toEqual([
      {
        file: 'a.jpg',
        fields: [{ field: 'ФИО', expected: 'Иванов Иван', actual: 'Петров Пётр' }],
      },
    ])
  })

  it('writes the detailed report with owner-only permissions', () => {
    const root = createRoot()
    const protectedDir = join(root, 'protected')
    const detailed = buildDetailedReport({
      startedAt: new Date(),
      finishedAt: new Date(),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
      expectedRows,
      actualRows,
    })

    const path = writeDetailedReport(protectedDir, detailed)

    expect(path).toBe(join(protectedDir, DETAILED_REPORT_FILE_NAME))
    expect(statSync(protectedDir).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(detailed)
  })

  it('reports a protected directory that cannot be prepared', () => {
    const root = createRoot()
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const detailed = buildDetailedReport({
      startedAt: new Date(),
      finishedAt: new Date(),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
      expectedRows,
      actualRows,
    })

    expect(codeOf(() => writeDetailedReport(join(blocker, 'protected'), detailed))).toBe(
      'detailed_report_dir_unavailable',
    )
  })

  it('enforces owner-only permissions on an existing protected directory', () => {
    const root = createRoot()
    const protectedDir = join(root, 'protected')
    mkdirSync(protectedDir, { mode: 0o755 })
    const detailed = buildDetailedReport({
      startedAt: new Date(),
      finishedAt: new Date(),
      appVersion: null,
      comparison: comparisonWith([{ file: 'a.jpg', mismatchedFields: ['ФИО'] }]),
      expectedRows,
      actualRows,
    })

    writeDetailedReport(protectedDir, detailed)

    expect(statSync(protectedDir).mode & 0o777).toBe(0o700)
  })
})

describe('scripts/ocr-regression/report.mjs exit codes', () => {
  it('maps a report failure onto an infrastructure exit code', () => {
    expect(exitCodeForReportError()).toBe(3)
  })
})

it('reports history metrics without the expected or recognized content', () => {
  const runDirectory = createRoot()
  const comparison = compareDocuments(
    [{ file: 'synthetic.jpg', values: { 'История болезни': 'Тест 10' } }],
    [{ 'История болезни': 'Тест 11' }],
  )
  const report = buildJsonReport({
    startedAt: new Date(0),
    finishedAt: new Date(1),
    appVersion: 'test',
    comparison,
    artifacts: artifacts(runDirectory),
  })
  expect(report.historyMetrics).toEqual(comparison.summary.historyMetrics)
  const text = formatTextReport(report)
  expect(text).toContain('History documents: 1')
  expect(text).toContain('History CER: 1/7 = 14.29%')
  expect(text).toContain('History WER: 1/2 = 50.00%')
  expect(text).toContain('Exit code: 1')
  expect(serializeJsonReport(report)).not.toContain('Тест')
  expect(text).not.toContain('Тест')
})
