import { describe, expect, it } from 'vitest'

import {
  EXTRACTION_FIELD_KEYS,
  type ExtractionFieldSnapshot,
  type ExtractionSnapshot,
} from '@/domain/extraction/index.ts'

describe('EXTRACTION_FIELD_KEYS', () => {
  it('lists the four target fields', () => {
    expect(EXTRACTION_FIELD_KEYS).toEqual([
      'fullName',
      'inpatientDays',
      'medicalHistory',
      'atrialFibrillationType',
    ])
  })
})

describe('ExtractionFieldSnapshot', () => {
  it('carries no extracted value and reports missing details as null', () => {
    const snapshot: ExtractionFieldSnapshot = {
      key: 'inpatientDays',
      matchedCaption: null,
      recognizedCaption: null,
      matchScore: null,
      sourceText: null,
      fullNameCleanup: null,
      medicalHistoryCleanup: null,
      diagnosis: null,
    }

    expect(Object.keys(snapshot)).not.toContain('value')
    expect(snapshot.sourceText).toBeNull()
    expect(snapshot.matchScore).toBeNull()
  })

  it('keeps a caption match score as a similarity rather than a confidence', () => {
    const snapshot: ExtractionFieldSnapshot = {
      key: 'atrialFibrillationType',
      matchedCaption: 'Диагноз',
      recognizedCaption: 'Диагноз',
      matchScore: 0.92,
      sourceText: 'I48.0 Фибрилляция предсердий',
      fullNameCleanup: null,
      medicalHistoryCleanup: null,
      diagnosis: {
        outcome: 'extracted',
        mergedText: 'I48.0 Фибрилляция предсердий',
        candidates: ['I48.0 Фибрилляция предсердий'],
        selectedCandidate: 'I48.0 Фибрилляция предсердий',
        codeRestoration: { detected: true, normalized: true },
      },
    }

    expect(Object.keys(snapshot)).not.toContain('confidence')
    expect(snapshot.matchScore).toBe(0.92)
  })
})

describe('ExtractionSnapshot', () => {
  it('aggregates per-field snapshots in field order', () => {
    const emptyField = (key: ExtractionFieldSnapshot['key']): ExtractionFieldSnapshot => ({
      key,
      matchedCaption: null,
      recognizedCaption: null,
      matchScore: null,
      sourceText: null,
      fullNameCleanup: null,
      medicalHistoryCleanup: null,
      diagnosis: null,
    })

    const snapshot: ExtractionSnapshot = {
      fields: EXTRACTION_FIELD_KEYS.map(emptyField),
    }

    expect(snapshot.fields.map((field) => field.key)).toEqual([...EXTRACTION_FIELD_KEYS])
  })
})
