import { describe, expect, it } from 'vitest'

import { isOCRError, isOCRErrorCode, OCR_ERROR_CODES } from '@confidentscan/ocr-core'

describe('OCR_ERROR_CODES', () => {
  it('exposes all documented OCR error codes', () => {
    expect(OCR_ERROR_CODES).toEqual([
      'initialization_failed',
      'recognition_failed',
      'unsupported_image',
      'aborted',
      'unknown_error',
    ])
  })
})

describe('isOCRErrorCode', () => {
  it.each(OCR_ERROR_CODES)('accepts the known code %s', (code) => {
    expect(isOCRErrorCode(code)).toBe(true)
  })

  it('rejects an unknown string', () => {
    expect(isOCRErrorCode('not_a_code')).toBe(false)
  })

  it('rejects an empty string', () => {
    expect(isOCRErrorCode('')).toBe(false)
  })

  it('rejects values that are not strings', () => {
    expect(isOCRErrorCode(undefined)).toBe(false)
    expect(isOCRErrorCode(null)).toBe(false)
    expect(isOCRErrorCode(42)).toBe(false)
    expect(isOCRErrorCode({ code: 'aborted' })).toBe(false)
  })
})

describe('isOCRError', () => {
  it('accepts a well-formed error', () => {
    expect(isOCRError({ code: 'recognition_failed', message: 'boom' })).toBe(true)
    expect(isOCRError({ code: 'aborted', message: '' })).toBe(true)
  })

  it('rejects an unknown code', () => {
    expect(isOCRError({ code: 'not_a_code', message: 'boom' })).toBe(false)
  })

  it('rejects a missing or non-string message', () => {
    expect(isOCRError({ code: 'aborted' })).toBe(false)
    expect(isOCRError({ code: 'aborted', message: 42 })).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isOCRError(undefined)).toBe(false)
    expect(isOCRError(null)).toBe(false)
    expect(isOCRError('aborted')).toBe(false)
    expect(isOCRError(42)).toBe(false)
  })
})
