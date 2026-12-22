import { describe, expect, it } from 'vitest'

import { createUpstreamFailureResult } from '@/domain/extraction/index.ts'

describe('createUpstreamFailureResult', () => {
  it('reports every field as an upstream-stage failure with the stage message', () => {
    const result = createUpstreamFailureResult('engine exploded')

    for (const field of [
      result.fullName,
      result.medicalHistory,
      result.inpatientDays,
      result.atrialFibrillationType,
    ]) {
      expect(field.status).toBe('error')
      expect(field.value).toBeNull()
      if (field.status === 'extracted') {
        throw new Error('an upstream failure must not carry a value')
      }
      expect(field.reasonCode).toBe('upstream-stage-failure')
      expect(field.message).toBe('engine exploded')
      expect(field.evidence).toEqual([])
    }
  })

  it('distinguishes a technical failure from four honest not-found fields', () => {
    const result = createUpstreamFailureResult('layout failed')

    expect(result.fullName.status).not.toBe('not_found')
    expect(result.medicalHistory.status).not.toBe('not_found')
    expect(result.inpatientDays.status).not.toBe('not_found')
    expect(result.atrialFibrillationType.status).not.toBe('not_found')
  })

  it('returns a fresh object on each call', () => {
    const first = createUpstreamFailureResult('boom')
    const second = createUpstreamFailureResult('boom')

    expect(first).not.toBe(second)
    expect(first).toEqual(second)
  })
})
