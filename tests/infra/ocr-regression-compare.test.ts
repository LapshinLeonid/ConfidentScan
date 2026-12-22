import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import {
  COMPARISON_FIELDS,
  CompareStageError,
  DAYS_FIELD,
  TEXT_FIELDS,
  compareDayField,
  compareDocuments,
  compareField,
  compareTextField,
  exitCodeForCompareError,
  isBlankValue,
  normalizeText,
  readActualRows,
} from '../../scripts/ocr-regression/compare.mjs'
import { EXCEL_SHEET_NAME, RESULT_COLUMNS } from '../../scripts/ocr-regression/result.mjs'

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-regression-compare-'))
  roots.push(root)
  return root
}

const writeActualWorkbook = (
  path: string,
  rows: readonly (readonly (string | number | null)[])[],
  options: { sheetName?: string; header?: readonly string[] } = {},
): void => {
  const sheet = XLSX.utils.aoa_to_sheet([
    [...(options.header ?? RESULT_COLUMNS)],
    ...rows.map((row) => [...row]),
  ])
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, options.sheetName ?? EXCEL_SHEET_NAME)
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }) as Buffer
  writeFileSync(path, buffer)
}

/** Run a comparison and return the stable code of the error it raised. */
const codeOf = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    if (error instanceof CompareStageError) {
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

describe('scripts/ocr-regression/compare.mjs field contract', () => {
  it('covers exactly the four export fields in their order', () => {
    expect(COMPARISON_FIELDS).toEqual([...RESULT_COLUMNS])
    expect(COMPARISON_FIELDS).toEqual([
      'ФИО',
      'История болезни',
      'Количество дней в стационаре',
      'Вид фибрилляции предсердий',
    ])
  })

  it('treats only the days field numerically', () => {
    expect(DAYS_FIELD).toBe('Количество дней в стационаре')
    expect(TEXT_FIELDS).toEqual(['ФИО', 'История болезни', 'Вид фибрилляции предсердий'])
    expect(TEXT_FIELDS).not.toContain(DAYS_FIELD)
  })
})

describe('scripts/ocr-regression/compare.mjs safe normalization', () => {
  it('treats empty cells as blank', () => {
    expect(isBlankValue(null)).toBe(true)
    expect(isBlankValue(undefined)).toBe(true)
    expect(isBlankValue('')).toBe(true)
    expect(isBlankValue('   \t\n')).toBe(true)
    expect(isBlankValue('x')).toBe(false)
    expect(isBlankValue(0)).toBe(false)
    expect(isBlankValue(7)).toBe(false)
  })

  it('collapses CRLF, CR and whitespace runs to a single space and trims', () => {
    expect(normalizeText('a\r\nb')).toBe('a b')
    expect(normalizeText('a\rb')).toBe('a b')
    expect(normalizeText('a\n\n\nb')).toBe('a b')
    expect(normalizeText('  a\t\t b  ')).toBe('a b')
    expect(normalizeText('a\u00a0b')).toBe('a b')
  })

  it('maps an empty cell to the empty string', () => {
    expect(normalizeText(null)).toBe('')
    expect(normalizeText(undefined)).toBe('')
    expect(normalizeText('   ')).toBe('')
  })

  it('preserves punctuation, case, digits and negations', () => {
    expect(normalizeText('Нет. Не выявлено, 12 мг')).toBe('Нет. Не выявлено, 12 мг')
  })
})

describe('scripts/ocr-regression/compare.mjs text comparison', () => {
  it('matches values that differ only in whitespace and line breaks', () => {
    expect(compareTextField('Иванов   Иван', 'Иванов Иван')).toBe(true)
    expect(compareTextField('Строка1\r\nСтрока2', 'Строка1 Строка2')).toBe(true)
    expect(compareTextField('  Анамнез  ', 'Анамнез')).toBe(true)
  })

  it('does not match on case or punctuation differences', () => {
    expect(compareTextField('Иванов Иван', 'иванов иван')).toBe(false)
    expect(compareTextField('Пароксизмальная форма', 'Пароксизмальная, форма')).toBe(false)
    expect(compareTextField('нет', 'не нет')).toBe(false)
  })

  it('matches an empty reference only with an empty actual value', () => {
    expect(compareTextField(null, null)).toBe(true)
    expect(compareTextField('', '   ')).toBe(true)
    expect(compareTextField(null, 'значение')).toBe(false)
    expect(compareTextField('значение', null)).toBe(false)
  })
})

describe('scripts/ocr-regression/compare.mjs numeric days comparison', () => {
  it('matches equal numbers regardless of their cell format', () => {
    expect(compareDayField(7, 7)).toBe(true)
    expect(compareDayField('7', 7)).toBe(true)
    expect(compareDayField(7, '7')).toBe(true)
    expect(compareDayField(' 7 ', 7)).toBe(true)
    expect(compareDayField(7, 7.0)).toBe(true)
  })

  it('does not match different numbers', () => {
    expect(compareDayField(7, 5)).toBe(false)
    expect(compareDayField('7', '5')).toBe(false)
    expect(compareDayField(7, 7.5)).toBe(false)
  })

  it('matches an empty reference only with an empty actual value', () => {
    expect(compareDayField(null, null)).toBe(true)
    expect(compareDayField('', '   ')).toBe(true)
    expect(compareDayField(null, 7)).toBe(false)
    expect(compareDayField(7, null)).toBe(false)
  })

  it('does not treat a non-numeric value as a number', () => {
    expect(compareDayField(7, 'семь')).toBe(false)
    expect(compareDayField('семь', 7)).toBe(false)
    expect(compareDayField('семь', 'семь')).toBe(false)
    expect(compareDayField(7, '7 дней')).toBe(false)
  })
})

describe('scripts/ocr-regression/compare.mjs field dispatch', () => {
  it('uses the numeric rule for the days field', () => {
    expect(compareField(DAYS_FIELD, '7', 7)).toBe(true)
    expect(compareField(DAYS_FIELD, 7, 5)).toBe(false)
  })

  it('uses the text rule for the other fields', () => {
    expect(compareField('ФИО', 'Иванов  Иван', 'Иванов Иван')).toBe(true)
    expect(compareField('История болезни', 'a\r\nb', 'a b')).toBe(true)
    expect(compareField('Вид фибрилляции предсердий', 'X', 'Y')).toBe(false)
  })
})

describe('scripts/ocr-regression/compare.mjs actual workbook reading', () => {
  it('reads rows keyed by the four fields in worksheet order', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeActualWorkbook(path, [
      ['Иванов Иван', 'Анамнез 1', 7, 'Пароксизмальная'],
      ['Петров Пётр', 'Анамнез 2', 5, 'Персистирующая'],
    ])

    const rows = readActualRows(path)

    expect(rows).toEqual([
      {
        ФИО: 'Иванов Иван',
        'История болезни': 'Анамнез 1',
        'Количество дней в стационаре': 7,
        'Вид фибрилляции предсердий': 'Пароксизмальная',
      },
      {
        ФИО: 'Петров Пётр',
        'История болезни': 'Анамнез 2',
        'Количество дней в стационаре': 5,
        'Вид фибрилляции предсердий': 'Персистирующая',
      },
    ])
  })

  it('reads a missing column as an empty value', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeActualWorkbook(path, [['Иванов Иван', 'Анамнез', 7, null]], {
      header: ['ФИО', 'История болезни', 'Количество дней в стационаре'],
    })

    const rows = readActualRows(path)

    expect(rows[0]?.['Вид фибрилляции предсердий']).toBeNull()
  })

  it('reports a missing worksheet as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeActualWorkbook(path, [['Иванов', 'Анамнез', 7, 'X']], { sheetName: 'Sheet1' })

    expect(codeOf(() => readActualRows(path))).toBe('actual_sheet_missing')
  })

  it('reports an unreadable file as an error', () => {
    const root = createRoot()
    const path = join(root, 'actual.xlsx')
    writeFileSync(path, 'not a spreadsheet')

    expect(codeOf(() => readActualRows(path))).toBe('actual_workbook_unreadable')
  })
})

describe('scripts/ocr-regression/compare.mjs document comparison', () => {
  const reference = (file: string, values: Record<string, string | number | null>) => ({
    file,
    values,
  })

  it('passes when every field of every document matches', () => {
    const result = compareDocuments(
      [
        reference('a.jpg', {
          ФИО: 'Иванов  Иван',
          'История болезни': 'a\r\nb',
          'Количество дней в стационаре': '7',
          'Вид фибрилляции предсердий': 'X',
        }),
      ],
      [
        {
          ФИО: 'Иванов Иван',
          'История болезни': 'a b',
          'Количество дней в стационаре': 7,
          'Вид фибрилляции предсердий': 'X',
        },
      ],
    )

    expect(result.summary).toMatchObject({
      documents: 1,
      passed: 1,
      failed: 0,
      comparedFields: 4,
      matchedFields: 4,
      mismatchedFields: 0,
    })
    expect(result.documents[0]).toMatchObject({ file: 'a.jpg', passed: true, mismatchedFields: [] })
  })

  it('compares all four fields for every document', () => {
    const result = compareDocuments(
      [
        reference('a.jpg', {
          ФИО: 'A',
          'История болезни': 'B',
          'Количество дней в стационаре': 1,
          'Вид фибрилляции предсердий': 'C',
        }),
        reference('b.jpg', {
          ФИО: 'D',
          'История болезни': 'E',
          'Количество дней в стационаре': 2,
          'Вид фибрилляции предсердий': 'F',
        }),
      ],
      [
        {
          ФИО: 'A',
          'История болезни': 'B',
          'Количество дней в стационаре': 1,
          'Вид фибрилляции предсердий': 'C',
        },
        {
          ФИО: 'D',
          'История болезни': 'E',
          'Количество дней в стационаре': 2,
          'Вид фибрилляции предсердий': 'F',
        },
      ],
    )

    expect(result.summary.comparedFields).toBe(8)
    expect(result.summary.matchedFields).toBe(8)
  })

  it('reports every mismatched field of a document by name only', () => {
    const result = compareDocuments(
      [
        reference('a.jpg', {
          ФИО: 'Иванов Иван',
          'История болезни': 'Анамнез',
          'Количество дней в стационаре': 7,
          'Вид фибрилляции предсердий': 'X',
        }),
      ],
      [
        {
          ФИО: 'Петров Пётр',
          'История болезни': 'Анамнез',
          'Количество дней в стационаре': 5,
          'Вид фибрилляции предсердий': 'X',
        },
      ],
    )

    expect(result.summary.failed).toBe(1)
    expect(result.summary.mismatchedFields).toBe(2)
    expect(result.documents[0]?.mismatchedFields).toEqual(['ФИО', 'Количество дней в стационаре'])
    expect(result.summary.mismatches).toEqual([
      { file: 'a.jpg', field: 'ФИО' },
      { file: 'a.jpg', field: 'Количество дней в стационаре' },
    ])
  })

  it('never puts field values into the result', () => {
    const result = compareDocuments(
      [
        reference('a.jpg', {
          ФИО: 'Секретный Пациент',
          'История болезни': 'Секретный анамнез',
          'Количество дней в стационаре': 7,
          'Вид фибрилляции предсердий': 'Секретный диагноз',
        }),
      ],
      [
        {
          ФИО: 'Другой',
          'История болезни': 'Другой',
          'Количество дней в стационаре': 5,
          'Вид фибрилляции предсердий': 'Другой',
        },
      ],
    )

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('Секретный')
    expect(serialized).not.toContain('Другой')
  })

  it('refuses to pair rows when the counts differ', () => {
    expect(
      codeOf(() =>
        compareDocuments([reference('a.jpg', { ФИО: 'A' })], [{ ФИО: 'A' }, { ФИО: 'B' }]),
      ),
    ).toBe('row_count_mismatch')
  })

  it('maps a row-count mismatch to code 1 and infrastructure errors to code 3', () => {
    expect(exitCodeForCompareError(new CompareStageError('row_count_mismatch', 'x'))).toBe(1)
    expect(exitCodeForCompareError(new CompareStageError('actual_workbook_unreadable', 'x'))).toBe(
      3,
    )
    expect(exitCodeForCompareError(new CompareStageError('actual_sheet_missing', 'x'))).toBe(3)
  })
})

describe('scripts/ocr-regression/compare.mjs synthetic boundary cases', () => {
  it('collapses a multi-line anamnesis with blank lines into single spaces', () => {
    const anamnesis =
      'Поступил планово.\r\n\r\nРанее   не лечился.\rДиагноз: фибрилляция предсердий.'

    expect(normalizeText(anamnesis)).toBe(
      'Поступил планово. Ранее не лечился. Диагноз: фибрилляция предсердий.',
    )
    expect(
      compareTextField(
        anamnesis,
        'Поступил планово. Ранее не лечился. Диагноз: фибрилляция предсердий.',
      ),
    ).toBe(true)
  })

  it('does not forgive a single differing character (no fuzzy matching)', () => {
    expect(compareTextField('Фибрилляция', 'Фибрилация')).toBe(false)
    expect(compareTextField('Пароксизмальная', 'Пароксизмальнаяа')).toBe(false)
    expect(compareTextField('12 мг', '12мг')).toBe(false)
  })

  it('exposes no fuzzy, similarity or percentage helper', async () => {
    const module = await import('../../scripts/ocr-regression/compare.mjs')
    const forbidden = /fuzzy|similar|percent|ratio|levenshtein|distance/i

    expect(Object.keys(module).filter((name) => forbidden.test(name))).toEqual([])
  })

  it('treats undefined and non-breaking spaces as empty', () => {
    expect(isBlankValue('\u00a0\t')).toBe(true)
    expect(normalizeText(undefined)).toBe('')
    expect(compareTextField(undefined, '   ')).toBe(true)
    expect(compareTextField(undefined, 'значение')).toBe(false)
  })

  it('handles numeric boundaries of the days field', () => {
    expect(compareDayField(0, '0')).toBe(true)
    expect(compareDayField(10, '10.0')).toBe(true)
    expect(compareDayField(Number.NaN, Number.NaN)).toBe(false)
    expect(compareDayField(0, '')).toBe(false)
    expect(compareDayField('', 0)).toBe(false)
  })
})

describe('supplementary history CER and WER', () => {
  const reference = (file: string, values: Record<string, string | number | null>) => ({
    file,
    values,
  })
  const history = (expected: string | null, actual: string | null) =>
    compareDocuments(
      [reference('synthetic.jpg', { 'История болезни': expected })],
      [{ 'История болезни': actual }],
    )

  it('normalizes NFC, case, and whitespace for metrics without changing the strict gate', () => {
    const result = history('ЁЖ  12\r\nмг 🙂', 'е\u0308ж 12 мг 🙂')
    expect(result.summary.historyMetrics).toEqual({
      documents: 1,
      cer: { distance: 0, referenceLength: 10, rate: 0 },
      wer: { distance: 0, referenceLength: 4, rate: 0 },
    })
    expect(result.summary.failed).toBe(1)
    expect(history('равно', 'равно').summary.failed).toBe(0)
  })

  it('counts Unicode code points, insertions, digits, and punctuation', () => {
    expect(history('🙂', '🙂🙂🙂').summary.historyMetrics.cer).toEqual({
      distance: 2,
      referenceLength: 1,
      rate: 2,
    })
    expect(history('10 мг.', '11 мг').summary.historyMetrics).toEqual({
      documents: 1,
      cer: { distance: 2, referenceLength: 6, rate: 2 / 6 },
      wer: { distance: 2, referenceLength: 2, rate: 1 },
    })
  })

  it('micro-averages edit distances, counts empty outputs as deletions and skips empty references only for metrics', () => {
    const result = compareDocuments(
      [
        reference('a.jpg', { 'История болезни': 'а 10' }),
        reference('b.jpg', { 'История болезни': 'длинно' }),
        reference('c.jpg', { 'История болезни': '   ' }),
      ],
      [
        { 'История болезни': 'а 11' },
        { 'История болезни': null },
        { 'История болезни': 'добавлено' },
      ],
    )
    expect(result.summary.historyMetrics).toEqual({
      documents: 2,
      cer: { distance: 7, referenceLength: 10, rate: 0.7 },
      wer: { distance: 2, referenceLength: 3, rate: 2 / 3 },
    })
    expect(result.summary.failed).toBe(3)
    expect(history(null, 'текст').summary.historyMetrics).toEqual({
      documents: 0,
      cer: { distance: 0, referenceLength: 0, rate: null },
      wer: { distance: 0, referenceLength: 0, rate: null },
    })
    expect(JSON.stringify(result)).not.toContain('длинно')
    expect(JSON.stringify(result)).not.toContain('добавлено')
  })
})
