import { describe, expect, it } from 'vitest'

import { isTextLine } from '@/domain/document/TextLine.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

const block: TextBlock = {
  id: 'block-1',
  text: 'Пациент',
  confidence: 92,
  bounds: { x: 0, y: 0, width: 40, height: 12 },
}

describe('isTextLine', () => {
  it('accepts a well-formed line', () => {
    expect(
      isTextLine({
        text: 'Пациент',
        bounds: { x: 0, y: 0, width: 40, height: 12 },
        order: 0,
        blocks: [block],
      }),
    ).toBe(true)
  })

  it('accepts a line without source blocks', () => {
    expect(
      isTextLine({
        text: '',
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        order: 3,
        blocks: [],
      }),
    ).toBe(true)
  })

  it('rejects an invalid bounding box', () => {
    expect(
      isTextLine({ text: 'x', bounds: { x: 0, y: 0, width: -1, height: 1 }, order: 0, blocks: [] }),
    ).toBe(false)
  })

  it('rejects a non-finite order', () => {
    expect(
      isTextLine({
        text: 'x',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        order: Number.NaN,
        blocks: [],
      }),
    ).toBe(false)
  })

  it('rejects a non-array blocks field', () => {
    expect(
      isTextLine({
        text: 'x',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        order: 0,
        blocks: 'none',
      }),
    ).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isTextLine(undefined)).toBe(false)
    expect(isTextLine(null)).toBe(false)
    expect(isTextLine('line')).toBe(false)
  })
})
