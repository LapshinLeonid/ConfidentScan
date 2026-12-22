import { describe, expect, it } from 'vitest'

import { OCR_ERROR_CODES } from '@confidentscan/ocr-core'
import { OCR_ERROR_MESSAGES, describeOCRError } from '@/domain/ocr/OCRErrorMessage.ts'

describe('OCR_ERROR_MESSAGES', () => {
  it('provides a non-empty human-readable message for every code', () => {
    for (const code of OCR_ERROR_CODES) {
      const message = OCR_ERROR_MESSAGES[code]
      expect(message.length).toBeGreaterThan(0)
    }
  })

  it('maps each code to a distinct message', () => {
    const messages = OCR_ERROR_CODES.map((code) => OCR_ERROR_MESSAGES[code])
    expect(new Set(messages).size).toBe(messages.length)
  })
})

describe('describeOCRError', () => {
  it('returns the message of the matching code', () => {
    expect(describeOCRError({ code: 'recognition_failed', message: 'blurred' })).toBe(
      OCR_ERROR_MESSAGES.recognition_failed,
    )
    expect(describeOCRError({ code: 'unsupported_image', message: 'gif' })).toBe(
      OCR_ERROR_MESSAGES.unsupported_image,
    )
  })

  it('ignores the technical engine detail for known codes', () => {
    const described = describeOCRError({
      code: 'recognition_failed',
      message: 'Failed to recognize the image: some low-level detail',
    })

    expect(described).toBe(OCR_ERROR_MESSAGES.recognition_failed)
    expect(described).not.toContain('low-level detail')
  })

  it('appends the engine detail for the unknown_error code', () => {
    const described = describeOCRError({ code: 'unknown_error', message: 'worker crashed' })

    expect(described).toBe(`${OCR_ERROR_MESSAGES.unknown_error} (worker crashed)`)
  })

  it('does not append an empty detail for the unknown_error code', () => {
    expect(describeOCRError({ code: 'unknown_error', message: '   ' })).toBe(
      OCR_ERROR_MESSAGES.unknown_error,
    )
  })
})
