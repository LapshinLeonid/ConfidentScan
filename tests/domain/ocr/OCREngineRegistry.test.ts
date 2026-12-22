import { describe, expect, it } from 'vitest'

import {
  DEFAULT_OCR_ENGINE_ID,
  findOCREngine,
  isOCREngineId,
  isOCREngineStatus,
  listOCREngines,
  OCR_ENGINE_REGISTRY,
  OCR_ENGINE_STATUSES,
} from '@confidentscan/ocr-core'

describe('OCR engine registry', () => {
  it('offers Tesseract and PaddleOCR, in display order', () => {
    expect(listOCREngines().map((engine) => engine.id)).toEqual(['tesseract', 'paddleocr'])
    expect(listOCREngines()).toBe(OCR_ENGINE_REGISTRY)
  })

  it('describes every engine with a label and a description', () => {
    for (const engine of listOCREngines()) {
      expect(engine.label.length).toBeGreaterThan(0)
      expect(engine.description.length).toBeGreaterThan(0)
    }
  })

  it('selects Tesseract by default', () => {
    expect(DEFAULT_OCR_ENGINE_ID).toBe('tesseract')
    expect(findOCREngine(DEFAULT_OCR_ENGINE_ID)?.id).toBe(DEFAULT_OCR_ENGINE_ID)
  })

  it('finds a registered engine by its identifier', () => {
    expect(findOCREngine('tesseract')?.label).toBe('Tesseract')
    expect(findOCREngine('paddleocr')?.label).toBe('PaddleOCR')
    expect(findOCREngine('missing')).toBeUndefined()
  })

  it('recognizes registered engine identifiers', () => {
    expect(isOCREngineId('tesseract')).toBe(true)
    expect(isOCREngineId('paddleocr')).toBe(true)
    expect(isOCREngineId('missing')).toBe(false)
    expect(isOCREngineId(42)).toBe(false)
    expect(isOCREngineId(null)).toBe(false)
  })

  it('declares the engine statuses and recognizes them', () => {
    expect(OCR_ENGINE_STATUSES).toEqual(['idle', 'initializing', 'ready', 'error'])
    expect(isOCREngineStatus('idle')).toBe(true)
    expect(isOCREngineStatus('ready')).toBe(true)
    expect(isOCREngineStatus('done')).toBe(false)
    expect(isOCREngineStatus(1)).toBe(false)
  })
})
