import { describe, expect, it } from 'vitest'

import { describeTargetFields } from '@/application/services/FieldExtractionService.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import { toExtractionValues } from '@/domain/extraction/ExtractionResult.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

const INPATIENT_CAPTION = 'Количество дней нахождения в медицинской организации'

/** Build a section with the given type, body text and optional provenance. */
function section(
  type: DocumentSection['type'],
  text: string,
  options: { readonly bodyBlockIds?: readonly string[] } = {},
): DocumentSection {
  return {
    type,
    title: null,
    text,
    bounds: { x: 0, y: 0, width: 400, height: 60 },
    ...(options.bodyBlockIds
      ? { provenance: { headingBlockIds: [], bodyBlockIds: [...options.bodyBlockIds] } }
      : {}),
  }
}

/** Build a layout line with the given text, order and source block. */
function line(text: string, order: number, blockId?: string): TextLine {
  const blocks: readonly TextBlock[] = blockId
    ? [
        {
          id: blockId,
          text,
          confidence: 90,
          bounds: { x: 0, y: order * 20, width: 300, height: 12 },
        },
      ]
    : []

  return { text, bounds: { x: 0, y: order * 20, width: 300, height: 12 }, order, blocks }
}

describe('describeTargetFields structured result', () => {
  it('reports every extracted field with its value and honest evidence', () => {
    const sections = [
      section('patientInfo', 'Фамилия, имя, отчество (при наличии): Иванов Иван Иванович', {
        bodyBlockIds: ['name-block'],
      }),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
      section('diagnosis', 'I48.0 Фибрилляция предсердий'),
    ]
    const lines = [line(INPATIENT_CAPTION, 0), line('12', 1, 'days-block')]

    const { result: structuredResult } = describeTargetFields(sections, lines)

    expect(structuredResult.fullName).toMatchObject({
      status: 'extracted',
      value: 'Иванов Иван Иванович',
    })
    expect(structuredResult.medicalHistory).toMatchObject({
      status: 'extracted',
      value: 'Пациент болеет в течение 5 лет.',
    })
    expect(structuredResult.inpatientDays).toMatchObject({ status: 'extracted', value: 12 })
    expect(structuredResult.atrialFibrillationType).toMatchObject({
      status: 'extracted',
      value: 'I48.0 Фибрилляция предсердий',
    })

    // The flat projection is derived from the structured result.
    expect(toExtractionValues(structuredResult)).toEqual({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
      inpatientDays: 12,
      atrialFibrillationType: 'I48.0 Фибрилляция предсердий',
    })

    if (structuredResult.fullName.status !== 'extracted') {
      throw new Error('full name should be extracted')
    }
    expect(structuredResult.fullName.evidence).toEqual([
      {
        section: 'patientInfo',
        lineOrders: [],
        blockIds: ['name-block'],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 0, y: 0, width: 400, height: 60 },
        },
        precision: 'approximate',
      },
    ])

    if (structuredResult.inpatientDays.status !== 'extracted') {
      throw new Error('inpatient days should be extracted')
    }
    expect(structuredResult.inpatientDays.evidence).toEqual([
      {
        section: null,
        lineOrders: [1],
        blockIds: ['days-block'],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 0, y: 20, width: 300, height: 12 },
        },
        precision: 'exact',
      },
    ])
  })

  it('reports every field as not_found when the document carries nothing', () => {
    const { result: structuredResult } = describeTargetFields([], [])

    expect(toExtractionValues(structuredResult)).toEqual({
      fullName: null,
      medicalHistory: null,
      inpatientDays: null,
      atrialFibrillationType: null,
    })

    const expectedReasons = {
      fullName: 'section-not-found',
      medicalHistory: 'section-not-found',
      inpatientDays: 'caption-not-found',
      atrialFibrillationType: 'section-not-found',
    } as const

    for (const key of Object.keys(expectedReasons) as (keyof typeof expectedReasons)[]) {
      const field = structuredResult[key]
      expect(field.status).toBe('not_found')
      if (field.status === 'extracted') {
        throw new Error('a field of an empty document must not be extracted')
      }
      expect(field.reasonCode).toBe(expectedReasons[key])
      expect(field.value).toBeNull()
    }
  })

  it('distinguishes a missing section from an empty section for a text field', () => {
    const missing = describeTargetFields([], []).result.fullName
    const empty = describeTargetFields([section('patientInfo', '   ')], []).result.fullName

    expect(missing).toMatchObject({ status: 'not_found', reasonCode: 'section-not-found' })
    expect(empty).toMatchObject({ status: 'not_found', reasonCode: 'section-empty' })
  })

  it('distinguishes a missing caption from a caption without a value for the inpatient days', () => {
    const missingCaption = describeTargetFields([], []).result.inpatientDays
    const captionWithoutValue = describeTargetFields([], [line(INPATIENT_CAPTION, 0)]).result
      .inpatientDays

    expect(missingCaption).toMatchObject({
      status: 'not_found',
      reasonCode: 'caption-not-found',
    })
    expect(captionWithoutValue).toMatchObject({
      status: 'not_found',
      reasonCode: 'value-not-found',
    })
  })

  it('distinguishes a missing diagnosis term from a negated one', () => {
    const missingTerm = describeTargetFields([section('diagnosis', 'Гипертоническая болезнь')], [])
      .result.atrialFibrillationType
    const negated = describeTargetFields(
      [section('diagnosis', 'Фибрилляция предсердий не выявлена')],
      [],
    ).result.atrialFibrillationType

    expect(missingTerm).toMatchObject({
      status: 'not_found',
      reasonCode: 'diagnosis-term-not-found',
    })
    expect(negated).toMatchObject({
      status: 'not_found',
      reasonCode: 'diagnosis-term-negated',
    })
  })

  it('distinguishes a missing full-name caption from a caption without a value', () => {
    const missingCaption = describeTargetFields(
      [section('patientInfo', 'Иванов Иван Иванович')],
      [],
    ).result.fullName
    const captionWithoutValue = describeTargetFields(
      [section('patientInfo', 'Фамилия, имя, отчество (при наличии):')],
      [],
    ).result.fullName

    expect(missingCaption).toMatchObject({
      status: 'not_found',
      reasonCode: 'caption-not-found',
    })
    expect(captionWithoutValue).toMatchObject({
      status: 'not_found',
      reasonCode: 'value-not-found',
    })
  })

  it('reports an explicitly rejected full-name candidate as invalid', () => {
    const sections = [section('patientInfo', 'Фамилия, имя, отчество (при наличии): п I В')]

    const { result: structuredResult } = describeTargetFields(sections, [])

    expect(structuredResult.fullName).toMatchObject({
      status: 'invalid',
      reasonCode: 'invalid-candidate',
      value: null,
    })
  })

  it('reports a rejected inpatient-days candidate as invalid', () => {
    const lines = [line(INPATIENT_CAPTION, 0), line('48 часов', 1, 'hours-block')]

    const { result: structuredResult } = describeTargetFields([], lines)

    expect(structuredResult.inpatientDays).toMatchObject({
      status: 'invalid',
      reasonCode: 'invalid-candidate',
      value: null,
    })
  })

  it('reports an ambiguous atrial-fibrillation wording as ambiguous', () => {
    const sections = [section('diagnosis', 'Фибрилляция предсердий\nМерцательная аритмия')]

    const { result: structuredResult } = describeTargetFields(sections, [])

    expect(structuredResult.atrialFibrillationType).toMatchObject({
      status: 'ambiguous',
      reasonCode: 'ambiguous-result',
      value: null,
    })
  })

  it('records an extractor failure as an error without losing the other fields', () => {
    const sections = [
      section('patientInfo', 'Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
    ]
    const throwingLines = new Proxy([] as TextLine[], {
      get() {
        throw new Error('layout exploded')
      },
    })

    const { result: structuredResult } = describeTargetFields(sections, throwingLines)

    expect(structuredResult.inpatientDays).toMatchObject({
      status: 'error',
      reasonCode: 'extractor-failure',
      value: null,
    })
    expect(structuredResult.medicalHistory).toMatchObject({
      status: 'error',
      reasonCode: 'extractor-failure',
      value: null,
    })
    expect(structuredResult.fullName.status).toBe('extracted')
    expect(toExtractionValues(structuredResult).fullName).toBe('Иванов Иван Иванович')
    expect(toExtractionValues(structuredResult).medicalHistory).toBeNull()
    expect(toExtractionValues(structuredResult).inpatientDays).toBeNull()
  })

  it('builds the snapshot from the same run without repeating the value', () => {
    const sections = [
      section('patientInfo', 'Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
    ]
    const lines = [line(INPATIENT_CAPTION, 0), line('12', 1)]

    const detail = describeTargetFields(sections, lines)

    expect(detail.snapshot.fields.map((field) => field.key)).toEqual([
      'fullName',
      'inpatientDays',
      'medicalHistory',
      'atrialFibrillationType',
    ])

    for (const field of detail.snapshot.fields) {
      expect(Object.keys(field)).not.toContain('value')
    }

    const inpatientDays = detail.snapshot.fields.find((field) => field.key === 'inpatientDays')
    expect(inpatientDays?.sourceText).toBe('12')
  })
})
