import { afterEach, describe, expect, it, vi } from 'vitest'

import { createUniqueId } from '@/shared/utils/id.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createUniqueId', () => {
  it('uses crypto.randomUUID when it is available', () => {
    const randomUUID = vi.fn(() => '00000000-0000-4000-8000-000000000000')
    vi.stubGlobal('crypto', { randomUUID })

    expect(createUniqueId()).toBe('00000000-0000-4000-8000-000000000000')
    expect(randomUUID).toHaveBeenCalledOnce()
  })

  it('falls back to crypto.getRandomValues when randomUUID is missing', () => {
    const getRandomValues = vi.fn((array: Uint8Array) => {
      array.fill(0xab)
      return array
    })
    vi.stubGlobal('crypto', { getRandomValues })

    const id = createUniqueId()

    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(id).toMatch(UUID_PATTERN)
  })

  it('falls back to Math.random when the Web Crypto API is unavailable', () => {
    vi.stubGlobal('crypto', undefined)

    const id = createUniqueId()

    expect(id).toMatch(UUID_PATTERN)
  })

  it('returns unique values on repeated calls', () => {
    const ids = new Set(Array.from({ length: 100 }, () => createUniqueId()))

    expect(ids.size).toBe(100)
  })
})
