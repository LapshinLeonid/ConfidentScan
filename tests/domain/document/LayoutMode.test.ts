import { describe, expect, it } from 'vitest'

import { DEFAULT_LAYOUT_MODE, LAYOUT_MODES, isLayoutMode } from '@/domain/document/LayoutMode.ts'

describe('LayoutMode', () => {
  it('lists every supported mode', () => {
    expect(LAYOUT_MODES).toEqual(['geometric', 'tesseract'])
  })

  it('prefers the native tesseract mode by default', () => {
    expect(DEFAULT_LAYOUT_MODE).toBe('tesseract')
  })

  it('accepts the supported modes', () => {
    expect(isLayoutMode('geometric')).toBe(true)
    expect(isLayoutMode('tesseract')).toBe(true)
  })

  it('rejects unknown or non-string values', () => {
    expect(isLayoutMode('native')).toBe(false)
    expect(isLayoutMode('')).toBe(false)
    expect(isLayoutMode(undefined)).toBe(false)
    expect(isLayoutMode(null)).toBe(false)
    expect(isLayoutMode(0)).toBe(false)
  })
})
