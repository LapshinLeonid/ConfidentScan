import { describe, expect, expectTypeOf, it } from 'vitest'

import {
  hasTextBlockBounds,
  isTextBlock,
  type OCRDocument as NeutralOCRDocument,
  type OCRTask,
  type TextBlock as NeutralTextBlock,
} from '@confidentscan/ocr-core'

import type { Document } from '@/domain/document/Document.ts'
import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type {
  MedicalOCRDocument,
  MedicalTextBlock,
  OCRDocument,
  TextBlock,
} from '@/domain/ocr/OCRDocument.ts'

const EVIDENCE: DiagnosisPrefixRetryEvidence = {
  status: 'confirmed',
  reason: null,
  firstAnchorWord: 'фибрилляция',
  secondAnchorWord: 'предсердий',
  confirmedCode: 'I48.2',
  crops: [],
}

const MEDICAL_BLOCK: MedicalTextBlock = {
  id: 'block-0',
  text: 'I48 2',
  confidence: 91,
  bounds: { x: 10, y: 20, width: 60, height: 20 },
  prefixRetry: EVIDENCE,
}

const MEDICAL_DOCUMENT: MedicalOCRDocument = {
  imageWidth: 800,
  imageHeight: 1200,
  text: 'I48 2',
  blocks: [MEDICAL_BLOCK],
}

describe('medical OCR result extension', () => {
  it('keeps the raw recognition, coordinates and confidence on the block', () => {
    expect(MEDICAL_BLOCK.text).toBe('I48 2')
    expect(MEDICAL_BLOCK.confidence).toBe(91)
    expect(MEDICAL_BLOCK.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
  })

  it('keeps the prefix-retry evidence and the skip reason on the medical contract', () => {
    expect(MEDICAL_BLOCK.prefixRetry).toEqual(EVIDENCE)
    expect(MEDICAL_BLOCK.prefixRetry?.confirmedCode).toBe('I48.2')

    const skipped: MedicalTextBlock = {
      id: 'block-1',
      text: '48 2',
      prefixRetrySkippedReason: 'the first anchor word is not fully present',
    }
    expect(skipped.prefixRetrySkippedReason).toBe('the first anchor word is not fully present')
  })

  it('is accepted by the neutral block guard, so it stays a valid OCR block', () => {
    expect(isTextBlock(MEDICAL_BLOCK)).toBe(true)
    expect(hasTextBlockBounds(MEDICAL_BLOCK)).toBe(true)
  })

  it('keeps a document with medical blocks a valid neutral OCR result', () => {
    expect(MEDICAL_DOCUMENT.blocks[0]?.prefixRetry?.status).toBe('confirmed')
    expectTypeOf<MedicalOCRDocument>().toMatchTypeOf<NeutralOCRDocument>()
    expectTypeOf<MedicalTextBlock>().toMatchTypeOf<NeutralTextBlock>()
    expectTypeOf<OCRDocument>().toMatchTypeOf<NeutralOCRDocument>()
    expectTypeOf<TextBlock>().toMatchTypeOf<NeutralTextBlock>()
  })

  it('adapts the application document onto the neutral OCR task', () => {
    expectTypeOf<Document>().toMatchTypeOf<OCRTask>()
    // The neutral task carries neither medical sections nor extracted fields.
    expectTypeOf<OCRTask>().not.toHaveProperty('sections')
    expectTypeOf<OCRTask>().not.toHaveProperty('extractionResult')
    expectTypeOf<Document>().toHaveProperty('sections')
    expectTypeOf<Document>().toHaveProperty('extractionResult')
  })
})
