import { describe, expect, it } from 'vitest'

import {
  DOCUMENT_SECTION_TYPES,
  DOCUMENT_FIELD_KEYS,
  FIELD_CAPTIONS,
  SECTION_CAPTIONS,
  captionSimilarity,
  isDocumentSection,
  isDocumentFieldKey,
  isProcessingJob,
  isTextBounds,
  isTextLine,
  isTextParagraph,
  matchFieldCaption,
  matchSectionCaption,
  normalizeCaption,
  PROCESSING_JOB_STATUSES,
  summarizeProcessingJob,
} from '@/domain/index.ts'

describe('domain barrel re-exports', () => {
  it('re-exports the structural helpers from the domain root', () => {
    expect(typeof isTextBounds).toBe('function')
    expect(typeof isTextLine).toBe('function')
    expect(typeof isTextParagraph).toBe('function')
    expect(typeof isDocumentSection).toBe('function')
    expect(typeof isProcessingJob).toBe('function')
    expect(typeof summarizeProcessingJob).toBe('function')
    expect(typeof normalizeCaption).toBe('function')
    expect(typeof captionSimilarity).toBe('function')
    expect(typeof matchSectionCaption).toBe('function')
    expect(typeof matchFieldCaption).toBe('function')
    expect(typeof isDocumentFieldKey).toBe('function')
  })

  it('re-exports the structural constants from the domain root', () => {
    expect(DOCUMENT_SECTION_TYPES).toHaveLength(3)
    expect(DOCUMENT_FIELD_KEYS).toHaveLength(5)
    expect(PROCESSING_JOB_STATUSES).toHaveLength(4)
    expect(SECTION_CAPTIONS.patientInfo).toContain('Сведения о пациенте')
    expect(FIELD_CAPTIONS.birthDate).toContain('Дата рождения')
  })
})
