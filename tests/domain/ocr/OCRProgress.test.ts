import { describe, expect, it } from 'vitest'

import {
  createOCRProgress,
  isOCRProgress,
  isOCRProgressStatus,
  OCR_PROGRESS_STATUSES,
} from '@confidentscan/ocr-core'

describe('OCR_PROGRESS_STATUSES', () => {
  it('exposes the engine-agnostic statuses', () => {
    expect(OCR_PROGRESS_STATUSES).toEqual(['initializing', 'recognizing'])
  })
})

describe('isOCRProgressStatus', () => {
  it.each(OCR_PROGRESS_STATUSES)('accepts the known status %s', (status) => {
    expect(isOCRProgressStatus(status)).toBe(true)
  })

  it('rejects an unknown string', () => {
    expect(isOCRProgressStatus('loading tesseract core')).toBe(false)
  })

  it('rejects values that are not strings', () => {
    expect(isOCRProgressStatus(undefined)).toBe(false)
    expect(isOCRProgressStatus(null)).toBe(false)
    expect(isOCRProgressStatus(0)).toBe(false)
    expect(isOCRProgressStatus({ status: 'recognizing' })).toBe(false)
  })
})

describe('isOCRProgress', () => {
  it('accepts a well-formed progress object', () => {
    expect(isOCRProgress({ status: 'initializing', progress: 0 })).toBe(true)
    expect(isOCRProgress({ status: 'recognizing', progress: 0.5 })).toBe(true)
    expect(isOCRProgress({ status: 'recognizing', progress: 1 })).toBe(true)
  })

  it('rejects an unknown status', () => {
    expect(isOCRProgress({ status: 'loading tesseract core', progress: 0.5 })).toBe(false)
  })

  it('rejects a progress fraction outside the closed range', () => {
    expect(isOCRProgress({ status: 'recognizing', progress: -0.1 })).toBe(false)
    expect(isOCRProgress({ status: 'recognizing', progress: 1.1 })).toBe(false)
    expect(isOCRProgress({ status: 'recognizing', progress: Number.NaN })).toBe(false)
    expect(isOCRProgress({ status: 'recognizing', progress: Number.POSITIVE_INFINITY })).toBe(false)
  })

  it('rejects a missing or non-numeric progress fraction', () => {
    expect(isOCRProgress({ status: 'recognizing' })).toBe(false)
    expect(isOCRProgress({ status: 'recognizing', progress: '0.5' })).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isOCRProgress(undefined)).toBe(false)
    expect(isOCRProgress(null)).toBe(false)
    expect(isOCRProgress('recognizing')).toBe(false)
    expect(isOCRProgress(0.5)).toBe(false)
  })
})

describe('createOCRProgress', () => {
  it('creates a progress object with the given status and fraction', () => {
    expect(createOCRProgress('initializing', 0.25)).toEqual({
      status: 'initializing',
      progress: 0.25,
    })
  })

  it('clamps the fraction to the closed range from 0 to 1', () => {
    expect(createOCRProgress('recognizing', -0.5).progress).toBe(0)
    expect(createOCRProgress('recognizing', 2).progress).toBe(1)
  })

  it('keeps boundary fractions unchanged', () => {
    expect(createOCRProgress('recognizing', 0).progress).toBe(0)
    expect(createOCRProgress('recognizing', 1).progress).toBe(1)
  })

  it('rejects an unknown status', () => {
    expect(() => createOCRProgress('loading tesseract core' as never, 0.5)).toThrow(TypeError)
  })

  it('rejects a non-finite fraction', () => {
    expect(() => createOCRProgress('recognizing', Number.NaN)).toThrow(TypeError)
    expect(() => createOCRProgress('recognizing', Number.POSITIVE_INFINITY)).toThrow(TypeError)
  })

  it('produces values accepted by the guard', () => {
    expect(isOCRProgress(createOCRProgress('initializing', 0.75))).toBe(true)
  })

  it('returns a frozen object', () => {
    const progress = createOCRProgress('recognizing', 0.5)

    expect(Object.isFrozen(progress)).toBe(true)
    expect(() => {
      // The object is frozen, so mutating a field must fail in strict mode.
      ;(progress as { progress: number }).progress = 1
    }).toThrow(TypeError)
  })
})
