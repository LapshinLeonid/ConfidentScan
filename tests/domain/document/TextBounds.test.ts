import { describe, expect, it } from 'vitest'

import { isTextBounds } from '@/domain/document/TextBounds.ts'

describe('isTextBounds', () => {
  it('accepts a well-formed rectangle', () => {
    expect(isTextBounds({ x: 0, y: 0, width: 10, height: 5 })).toBe(true)
  })

  it('accepts zero-sized and negative-offset rectangles', () => {
    expect(isTextBounds({ x: -3, y: 12, width: 0, height: 0 })).toBe(true)
  })

  it('rejects a negative size', () => {
    expect(isTextBounds({ x: 0, y: 0, width: -1, height: 5 })).toBe(false)
    expect(isTextBounds({ x: 0, y: 0, width: 5, height: -1 })).toBe(false)
  })

  it('rejects non-finite coordinates', () => {
    expect(isTextBounds({ x: Number.NaN, y: 0, width: 1, height: 1 })).toBe(false)
    expect(isTextBounds({ x: 0, y: Number.POSITIVE_INFINITY, width: 1, height: 1 })).toBe(false)
  })

  it('rejects missing fields', () => {
    expect(isTextBounds({ x: 0, y: 0, width: 1 })).toBe(false)
    expect(isTextBounds({})).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isTextBounds(undefined)).toBe(false)
    expect(isTextBounds(null)).toBe(false)
    expect(isTextBounds('0,0,1,1')).toBe(false)
    expect(isTextBounds(42)).toBe(false)
  })
})
