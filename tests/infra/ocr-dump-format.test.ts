import { describe, expect, it } from 'vitest'

import {
  CONTINUATION_INDENT,
  DUMP_FIELDS,
  DumpStageError,
  FIELD_INDENT,
  buildDumpLines,
  formatCellValue,
  parseDiagnosticsBuildId,
} from '../../scripts/ocr-dump/dump.mjs'
import { RESULT_COLUMNS } from '../../scripts/ocr-regression/result.mjs'

const row = (values: Record<string, string | number | null>) => values

describe('scripts/ocr-dump/dump.mjs', () => {
  it('renders the four target fields in the export contract order', () => {
    expect(DUMP_FIELDS).toEqual(RESULT_COLUMNS)
  })

  it('renders a heading and one line per field for every document', () => {
    const lines = buildDumpLines(
      [{ file: 'discharge-001.jpg' }, { file: 'discharge-002.png' }],
      [
        row({
          ФИО: 'Иванов Иван Иванович',
          'История болезни': 'Пациент поступил с жалобами на перебои в работе сердца.',
          'Количество дней в стационаре': 7,
          'Вид фибрилляции предсердий': 'Персистирующая форма фибрилляции предсердий',
        }),
        row({
          ФИО: 'Петров Пётр Петрович',
          'История болезни': 'Со слов пациента, нарушение ритма отмечает.',
          'Количество дней в стационаре': 5,
          'Вид фибрилляции предсердий': 'Пароксизмальная форма фибрилляции предсердий',
        }),
      ],
    )

    expect(lines).toContain('===== document 1/2: discharge-001.jpg =====')
    expect(lines).toContain('===== document 2/2: discharge-002.png =====')
    expect(lines).toContain(`${FIELD_INDENT}ФИО: Иванов Иван Иванович`)
    expect(lines).toContain(`${FIELD_INDENT}Количество дней в стационаре: 7`)
    expect(lines).toContain(`${FIELD_INDENT}ФИО: Петров Пётр Петрович`)
    // Every document contributes exactly one heading and four field lines plus
    // the continuation lines of a multi-line value.
    const headings = lines.filter((line) => line.startsWith('===== document'))
    expect(headings).toHaveLength(2)
  })

  it('pairs rows by position and keeps the reference file names', () => {
    const lines = buildDumpLines(
      [{ file: 'a.jpg' }, { file: 'b.jpg' }],
      [row({ ФИО: 'первый' }), row({ ФИО: 'второй' })],
    )

    const firstHeading = lines.indexOf('===== document 1/2: a.jpg =====')
    const secondHeading = lines.indexOf('===== document 2/2: b.jpg =====')
    const firstValue = lines.indexOf(`${FIELD_INDENT}ФИО: первый`)
    const secondValue = lines.indexOf(`${FIELD_INDENT}ФИО: второй`)
    expect(firstHeading).toBeGreaterThanOrEqual(0)
    expect(firstValue).toBeGreaterThan(firstHeading)
    expect(secondHeading).toBeGreaterThan(firstValue)
    expect(secondValue).toBeGreaterThan(secondHeading)
  })

  it('splits a multi-line value into indented continuation lines', () => {
    const lines = buildDumpLines(
      [{ file: 'a.jpg' }],
      [
        row({
          'История болезни': 'Первая строка анамнеза.\nВторая строка анамнеза.',
        }),
      ],
    )

    expect(lines).toContain(`${FIELD_INDENT}История болезни: Первая строка анамнеза.`)
    expect(lines).toContain(`${CONTINUATION_INDENT}Вторая строка анамнеза.`)
  })

  it('renders a missing or empty cell as an empty value', () => {
    const lines = buildDumpLines([{ file: 'a.jpg' }], [row({ ФИО: null })])
    expect(lines).toContain(`${FIELD_INDENT}ФИО: `)
    expect(lines).toContain(`${FIELD_INDENT}История болезни: `)
  })

  it('renders a numeric days value without changing its digits', () => {
    expect(formatCellValue(12)).toBe('12')
    expect(formatCellValue('12')).toBe('12')
    expect(formatCellValue(null)).toBe('')
    expect(formatCellValue(undefined)).toBe('')
  })

  it('refuses to pair rows when the counts differ', () => {
    expect(() => buildDumpLines([{ file: 'a.jpg' }], [])).toThrow(DumpStageError)
    expect(() => buildDumpLines([{ file: 'a.jpg' }], [])).toThrow(/не совпадает/)
  })

  it('accepts an empty set', () => {
    expect(buildDumpLines([], [])).toEqual([])
  })

  it('names the engine in every document heading when one is given', () => {
    const lines = buildDumpLines(
      [{ file: 'a.jpg' }, { file: 'b.jpg' }],
      [row({ ФИО: 'первый' }), row({ ФИО: 'второй' })],
      'paddleocr',
    )

    expect(lines).toContain('===== document 1/2: a.jpg (engine: paddleocr) =====')
    expect(lines).toContain('===== document 2/2: b.jpg (engine: paddleocr) =====')
  })

  it('keeps the heading engine-free when no engine is given', () => {
    const lines = buildDumpLines([{ file: 'a.jpg' }], [row({ ФИО: 'значение' })])
    expect(lines).toContain('===== document 1/1: a.jpg =====')
  })

  it('keeps the values of two engines attributable by their headings', () => {
    const expected = [{ file: 'a.jpg' }]
    const actual = [row({ ФИО: 'значение' })]
    const tesseract = buildDumpLines(expected, actual, 'tesseract')
    const paddle = buildDumpLines(expected, actual, 'paddleocr')

    expect(tesseract).not.toEqual(paddle)
    expect(tesseract.join('\n')).toContain('engine: tesseract')
    expect(paddle.join('\n')).toContain('engine: paddleocr')
  })

  it('names the build that produced the values when one is given', () => {
    const lines = buildDumpLines(
      [{ file: 'a.jpg' }],
      [row({ ФИО: 'значение' })],
      'paddleocr',
      'abc1234',
    )

    expect(lines[0]).toBe('Build: abc1234')
  })

  it('keeps the report free of a build line when none is given', () => {
    const lines = buildDumpLines([{ file: 'a.jpg' }], [row({ ФИО: 'значение' })], 'tesseract')

    expect(lines.some((line) => line.startsWith('Build:'))).toBe(false)
  })
})

describe('scripts/ocr-dump/dump.mjs build identifier', () => {
  it('reads the commit from a diagnostic report header', () => {
    const report = ['OCR DIAGNOSTICS', 'Application version: 1.2.3', 'Commit: abc1234', ''].join(
      '\n',
    )

    expect(parseDiagnosticsBuildId(report)).toBe('abc1234')
  })

  it('returns nothing when the report carries no commit', () => {
    expect(parseDiagnosticsBuildId('OCR DIAGNOSTICS\nApplication version: 1.2.3\n')).toBeUndefined()
  })

  it('ignores an empty commit value', () => {
    expect(parseDiagnosticsBuildId('Commit: \n')).toBeUndefined()
  })
})
