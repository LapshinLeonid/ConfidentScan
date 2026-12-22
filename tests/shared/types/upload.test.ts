import { describe, expect, it } from 'vitest'

import { isUploadErrorCode, UPLOAD_ERROR_CODES } from '@/shared/types/upload.ts'

describe('UPLOAD_ERROR_CODES', () => {
  it('exposes all documented upload error codes', () => {
    expect(UPLOAD_ERROR_CODES).toEqual([
      'unsupported_format',
      'file_too_large',
      'image_too_large',
      'empty_file',
      'decode_failed',
      'duplicate_file',
      'batch_limit_exceeded',
      'unknown_error',
    ])
  })
})

describe('isUploadErrorCode', () => {
  it.each(UPLOAD_ERROR_CODES)('accepts the known code %s', (code) => {
    expect(isUploadErrorCode(code)).toBe(true)
  })

  it('rejects an unknown string', () => {
    expect(isUploadErrorCode('not_a_code')).toBe(false)
  })

  it('rejects an empty string', () => {
    expect(isUploadErrorCode('')).toBe(false)
  })

  it('rejects values that are not strings', () => {
    expect(isUploadErrorCode(undefined)).toBe(false)
    expect(isUploadErrorCode(null)).toBe(false)
    expect(isUploadErrorCode(42)).toBe(false)
    expect(isUploadErrorCode({ code: 'empty_file' })).toBe(false)
  })
})
