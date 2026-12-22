import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import {
  EXCEL_SHEET_NAME,
  RESULT_COLUMNS,
  ResultStageError,
  actualWorkbookName,
  actualWorkbookPath,
  createRunDirectory,
  diagnosticsReportPath,
  exitCodeForResultError,
  formatRunTimestamp,
  validateActualWorkbook,
} from '../../scripts/ocr-regression/result.mjs'

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-regression-result-'))
  roots.push(root)
  return root
}

const writeWorkbook = (
  path: string,
  options: {
    sheetName?: string
    header?: readonly string[]
    rows?: readonly (readonly (string | number)[])[]
  } = {},
): void => {
  const header = options.header ? [...options.header] : [...RESULT_COLUMNS]
  const rows = options.rows ?? [['Иванов Иван', 'Анамнез', 7, 'Пароксизмальная']]
  const data: (string | number)[][] = [header, ...rows.map((row) => [...row])]
  const sheet = XLSX.utils.aoa_to_sheet(data)
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, options.sheetName ?? EXCEL_SHEET_NAME)
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }) as Buffer
  writeFileSync(path, buffer)
}

/** Run a validation and return the stable code of the error it raised. */
const codeOf = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    if (error instanceof ResultStageError) {
      return error.code
    }
    throw error
  }
  throw new Error('expected the action to throw')
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('scripts/ocr-regression/result.mjs artifact naming', () => {
  it('formats a timestamp from the local date components', () => {
    expect(formatRunTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405')
  })

  it('pads every component to two digits', () => {
    expect(formatRunTimestamp(new Date(2026, 10, 9, 23, 59, 9))).toBe('20261109-235909')
  })

  it('builds the actual workbook name with the expected prefix and extension', () => {
    expect(actualWorkbookName('20260102-030405')).toBe('actual-20260102-030405.xlsx')
  })

  it('places the actual workbook inside the run directory', () => {
    expect(actualWorkbookPath('/reports/run-20260102-030405', '20260102-030405')).toBe(
      '/reports/run-20260102-030405/actual-20260102-030405.xlsx',
    )
  })

  it('names the diagnostic report after the engine inside the protected directory', () => {
    expect(diagnosticsReportPath('/protected', '20260102-030405', 'paddleocr')).toBe(
      '/protected/paddleocr-diagnostics-20260102-030405.txt',
    )
  })
})

describe('scripts/ocr-regression/result.mjs run isolation', () => {
  it('creates a run directory under the report root', () => {
    const root = createRoot()
    const reportDir = join(root, 'reports')

    const runDir = createRunDirectory(reportDir, '20260102-030405')

    expect(runDir).toBe(join(reportDir, 'run-20260102-030405'))
    expect(statSync(runDir).isDirectory()).toBe(true)
  })

  it('never reuses a run directory for the same timestamp', () => {
    const root = createRoot()
    const reportDir = join(root, 'reports')

    const first = createRunDirectory(reportDir, '20260102-030405')
    const second = createRunDirectory(reportDir, '20260102-030405')

    expect(first).not.toBe(second)
    expect(second).toBe(join(reportDir, 'run-20260102-030405-1'))
    expect(statSync(first).isDirectory()).toBe(true)
    expect(statSync(second).isDirectory()).toBe(true)
  })

  it('keeps artifacts of parallel runs separate', () => {
    const root = createRoot()
    const reportDir = join(root, 'reports')
    const first = createRunDirectory(reportDir, '20260102-030405')
    const second = createRunDirectory(reportDir, '20260102-030405')

    writeWorkbook(actualWorkbookPath(first, '20260102-030405'), {
      rows: [['Иванов', 'Анамнез', 7, 'X']],
    })
    writeWorkbook(actualWorkbookPath(second, '20260102-030405'), {
      rows: [
        ['Иванов', 'Анамнез', 7, 'X'],
        ['Петров', 'Анамнез', 5, 'Y'],
      ],
    })

    expect(validateActualWorkbook(actualWorkbookPath(first, '20260102-030405'), 1).rowCount).toBe(1)
    expect(validateActualWorkbook(actualWorkbookPath(second, '20260102-030405'), 2).rowCount).toBe(
      2,
    )
  })

  it('fails when the report root cannot be created', () => {
    const root = createRoot()
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'not a directory')

    expect(codeOf(() => createRunDirectory(join(blocker, 'reports'), '20260102-030405'))).toBe(
      'report_dir_unavailable',
    )
  })
})

describe('scripts/ocr-regression/result.mjs workbook validation', () => {
  it('accepts a well-formed workbook and reports its structure', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, {
      rows: [
        ['Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
        ['Петров Пётр', 'Другой анамнез', 5, 'Персистирующая'],
      ],
    })

    const actual = validateActualWorkbook(path, 2)

    expect(actual.sheetName).toBe(EXCEL_SHEET_NAME)
    expect(actual.columns).toEqual([...RESULT_COLUMNS])
    expect(actual.rowCount).toBe(2)
  })

  it('accepts a header-only workbook when no image was processed', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, { rows: [] })

    expect(validateActualWorkbook(path, 0).rowCount).toBe(0)
  })

  it('reports a missing download as an error', () => {
    const root = createRoot()

    expect(codeOf(() => validateActualWorkbook(join(root, 'missing.xlsx'), 1))).toBe(
      'actual_workbook_missing',
    )
  })

  it('reports an empty download as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeFileSync(path, '')

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_workbook_empty')
  })

  it('reports a non-workbook download as unreadable', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeFileSync(path, 'not a spreadsheet')

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_workbook_unreadable')
  })

  it('reports a missing worksheet as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, { sheetName: 'Sheet1' })

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_sheet_missing')
  })

  it('reports a reordered header as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, {
      header: [
        'ФИО',
        'Количество дней в стационаре',
        'История болезни',
        'Вид фибрилляции предсердий',
      ],
    })

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_columns_mismatch')
  })

  it('reports a missing column as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, {
      header: ['ФИО', 'История болезни', 'Количество дней в стационаре'],
    })

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_columns_mismatch')
  })

  it('reports an unexpected extra column as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, { header: [...RESULT_COLUMNS, 'Лишняя колонка'] })

    expect(codeOf(() => validateActualWorkbook(path, 1))).toBe('actual_columns_mismatch')
  })

  it('reports a row count that differs from the processed image count', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path, { rows: [['Иванов', 'Анамнез', 7, 'X']] })

    expect(codeOf(() => validateActualWorkbook(path, 3))).toBe('actual_row_count_mismatch')
  })

  it('reads the download without modifying it', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeWorkbook(path)
    const before = readFileSync(path)

    validateActualWorkbook(path, 1)

    expect(readFileSync(path).equals(before)).toBe(true)
  })

  it('maps artifact regressions to code 1 and an unavailable report root to code 3', () => {
    expect(exitCodeForResultError(new ResultStageError('actual_workbook_missing', 'x'))).toBe(1)
    expect(exitCodeForResultError(new ResultStageError('actual_workbook_empty', 'x'))).toBe(1)
    expect(exitCodeForResultError(new ResultStageError('actual_sheet_missing', 'x'))).toBe(1)
    expect(exitCodeForResultError(new ResultStageError('actual_columns_mismatch', 'x'))).toBe(1)
    expect(exitCodeForResultError(new ResultStageError('actual_row_count_mismatch', 'x'))).toBe(1)
    expect(exitCodeForResultError(new ResultStageError('report_dir_unavailable', 'x'))).toBe(3)
  })

  it('keeps the sheet name and columns in sync with the export contract', () => {
    expect(EXCEL_SHEET_NAME).toBe('Результаты')
    expect(RESULT_COLUMNS).toEqual([
      'ФИО',
      'История болезни',
      'Количество дней в стационаре',
      'Вид фибрилляции предсердий',
    ])
  })
})
