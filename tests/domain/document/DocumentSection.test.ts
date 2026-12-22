import { describe, expect, it } from 'vitest'

import {
  DOCUMENT_SECTION_TYPES,
  isDocumentSection,
  isDocumentSectionType,
} from '@/domain/document/DocumentSection.ts'

const bounds = { x: 0, y: 0, width: 200, height: 40 }

describe('DOCUMENT_SECTION_TYPES', () => {
  it('exposes the documented section kinds', () => {
    expect(DOCUMENT_SECTION_TYPES).toEqual(['patientInfo', 'diagnosis', 'medicalHistory'])
  })
})

describe('isDocumentSectionType', () => {
  it.each(DOCUMENT_SECTION_TYPES)('accepts the known type %s', (type) => {
    expect(isDocumentSectionType(type)).toBe(true)
  })

  it('rejects an unknown string', () => {
    expect(isDocumentSectionType('unknown')).toBe(false)
  })

  it('rejects values that are not strings', () => {
    expect(isDocumentSectionType(undefined)).toBe(false)
    expect(isDocumentSectionType(null)).toBe(false)
    expect(isDocumentSectionType({ type: 'diagnosis' })).toBe(false)
  })
})

describe('isDocumentSection', () => {
  it('accepts a section with a heading', () => {
    expect(isDocumentSection({ type: 'diagnosis', title: 'Диагноз', text: '...', bounds })).toBe(
      true,
    )
  })

  it('accepts a section without a heading and with empty text', () => {
    expect(isDocumentSection({ type: 'medicalHistory', title: null, text: '', bounds })).toBe(true)
  })

  it('rejects an unknown section type', () => {
    expect(isDocumentSection({ type: 'other', title: null, text: '', bounds })).toBe(false)
  })

  it('rejects a non-string, non-null title', () => {
    expect(isDocumentSection({ type: 'diagnosis', title: 5, text: '', bounds })).toBe(false)
  })

  it('rejects invalid bounds', () => {
    expect(
      isDocumentSection({ type: 'diagnosis', title: null, text: '', bounds: { x: 0, y: 0 } }),
    ).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isDocumentSection(undefined)).toBe(false)
    expect(isDocumentSection(null)).toBe(false)
    expect(isDocumentSection('diagnosis')).toBe(false)
  })
})
