import { describe, expect, it } from 'vitest'

import {
  ambiguousField,
  extractedField,
  notFoundField,
  toExtractionValues,
  type ExtractionResult,
} from '@/domain/extraction/index.ts'

describe('toExtractionValues', () => {
  it('projects every extracted value onto the flat representation', () => {
    const structured: ExtractionResult = {
      fullName: extractedField('Петров Пётр Петрович'),
      medicalHistory: extractedField('Анамнез заболевания'),
      inpatientDays: extractedField(7),
      atrialFibrillationType: extractedField('Пароксизмальная'),
    }

    expect(toExtractionValues(structured)).toEqual({
      fullName: 'Петров Пётр Петрович',
      medicalHistory: 'Анамнез заболевания',
      inpatientDays: 7,
      atrialFibrillationType: 'Пароксизмальная',
    })
  })

  it('preserves a real numeric zero of the inpatient-days field', () => {
    const structured: ExtractionResult = {
      fullName: notFoundField('Не найдено'),
      medicalHistory: notFoundField('Не найдено'),
      inpatientDays: extractedField(0),
      atrialFibrillationType: notFoundField('Не найдено'),
    }

    expect(toExtractionValues(structured).inpatientDays).toBe(0)
  })

  it('returns null for every unsuccessful field regardless of its status', () => {
    const structured: ExtractionResult = {
      fullName: notFoundField('Не найдено'),
      medicalHistory: ambiguousField('Неоднозначно'),
      inpatientDays: extractedField(3),
      atrialFibrillationType: ambiguousField('Неоднозначно'),
    }

    expect(toExtractionValues(structured)).toEqual({
      fullName: null,
      medicalHistory: null,
      inpatientDays: 3,
      atrialFibrillationType: null,
    })
  })

  it('returns a fresh values object on every call', () => {
    const structured: ExtractionResult = {
      fullName: extractedField('Иванов Иван Иванович'),
      medicalHistory: extractedField('Анамнез'),
      inpatientDays: extractedField(5),
      atrialFibrillationType: extractedField('Постоянная'),
    }

    const first = toExtractionValues(structured)
    const second = toExtractionValues(structured)

    expect(first).not.toBe(second)
    expect(first).toEqual(second)
  })
})
