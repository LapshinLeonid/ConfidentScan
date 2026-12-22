import { describe, expect, it } from 'vitest'

import { EXCEL_COLUMNS, type ExcelRow } from '@/domain/extraction/index.ts'

describe('EXCEL_COLUMNS', () => {
  it('lists exactly the four export columns in the required order', () => {
    expect(EXCEL_COLUMNS).toEqual([
      'ФИО',
      'История болезни',
      'Количество дней в стационаре',
      'Вид фибрилляции предсердий',
    ])
  })

  it('declares every column as a non-empty unique header', () => {
    expect(new Set(EXCEL_COLUMNS).size).toBe(EXCEL_COLUMNS.length)
    for (const column of EXCEL_COLUMNS) {
      expect(column.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('ExcelRow', () => {
  it('accepts a row whose numeric column is a real number', () => {
    const row: ExcelRow = {
      ФИО: 'Иванов Иван Иванович',
      'История болезни': 'Анамнез заболевания',
      'Количество дней в стационаре': 7,
      'Вид фибрилляции предсердий': 'Пароксизмальная',
    }

    expect(Object.keys(row)).toEqual([...EXCEL_COLUMNS])
  })

  it('accepts an empty row with an empty numeric cell', () => {
    const row: ExcelRow = {
      ФИО: '',
      'История болезни': '',
      'Количество дней в стационаре': null,
      'Вид фибрилляции предсердий': '',
    }

    expect(row['Количество дней в стационаре']).toBeNull()
  })
})
