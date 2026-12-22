import { describe, expect, it } from 'vitest'

import type { TextLine } from '@/domain/document/TextLine.ts'
import { isTextParagraph } from '@/domain/document/TextParagraph.ts'

const line: TextLine = {
  text: 'Анамнез заболевания',
  bounds: { x: 0, y: 0, width: 100, height: 12 },
  order: 0,
  blocks: [],
}

describe('isTextParagraph', () => {
  it('accepts a well-formed paragraph', () => {
    expect(
      isTextParagraph({
        text: 'Анамнез заболевания',
        bounds: { x: 0, y: 0, width: 100, height: 12 },
        order: 1,
        lines: [line],
      }),
    ).toBe(true)
  })

  it('accepts an empty paragraph', () => {
    expect(
      isTextParagraph({
        text: '',
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        order: 0,
        lines: [],
      }),
    ).toBe(true)
  })

  it('rejects a paragraph with an invalid line', () => {
    expect(
      isTextParagraph({
        text: 'x',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        order: 0,
        lines: [{ text: 'x' }],
      }),
    ).toBe(false)
  })

  it('rejects a non-array lines field', () => {
    expect(
      isTextParagraph({
        text: 'x',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        order: 0,
        lines: null,
      }),
    ).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isTextParagraph(undefined)).toBe(false)
    expect(isTextParagraph(null)).toBe(false)
    expect(isTextParagraph([])).toBe(false)
  })
})
