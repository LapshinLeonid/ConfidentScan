import { describe, expect, it } from 'vitest'

import {
  PHI_FIELD_NAMES,
  PhiLeakError,
  assertNoPhiFields,
  findPhiFields,
  stripPhiFields,
  type PipelineDiagnosticsReport,
} from '@/domain/diagnostics/index.ts'

describe('PHI_FIELD_NAMES', () => {
  it('covers the personal and medical identifiers of the export contract', () => {
    expect(PHI_FIELD_NAMES).toEqual(
      expect.arrayContaining(['fullname', 'medicalhistory', 'diagnosis']),
    )
  })

  it('covers free-text fields that could carry recognized medical content', () => {
    expect(PHI_FIELD_NAMES).toEqual(expect.arrayContaining(['text', 'recognizedtext']))
  })
})

describe('findPhiFields', () => {
  it('returns an empty list for a clean numeric report', () => {
    const report: PipelineDiagnosticsReport = {
      applicationVersion: '1.0.0',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      models: [{ role: 'detector', id: 'det.onnx', sha256: 'a'.repeat(64), byteLength: 1 }],
      dictionary: { size: 163, useSpaceChar: true, sha256: 'b'.repeat(64) },
      stages: [],
      warnings: [],
      errors: [],
    }

    expect(findPhiFields(report)).toEqual([])
  })

  it('finds nested forbidden fields regardless of case and separators', () => {
    const payload = {
      documents: [
        { full_name: 'Иванов И.И.', nested: { DiagnoSiS: 'J45' } },
        { recognizedText: 'secret' },
      ],
    }

    expect(findPhiFields(payload)).toEqual([
      'documents[0].full_name',
      'documents[0].nested.DiagnoSiS',
      'documents[1].recognizedText',
    ])
  })

  it('returns an empty list for primitives and arrays of primitives', () => {
    expect(findPhiFields(42)).toEqual([])
    expect(findPhiFields('fullName')).toEqual([])
    expect(findPhiFields([1, 2, 3])).toEqual([])
  })
})

describe('assertNoPhiFields', () => {
  it('accepts a clean payload', () => {
    expect(() => assertNoPhiFields({ shape: [1, 3, 48, 96], min: 0, max: 1 })).not.toThrow()
  })

  it('throws a typed error that lists the offending fields', () => {
    const error = (() => {
      try {
        assertNoPhiFields({ medicalHistory: 'text' })
        return null
      } catch (cause: unknown) {
        return cause
      }
    })()

    expect(error).toBeInstanceOf(PhiLeakError)
    expect((error as PhiLeakError).fields).toEqual(['medicalHistory'])
  })
})

describe('stripPhiFields', () => {
  it('removes forbidden fields recursively without mutating the input', () => {
    const payload = {
      model: 'det.onnx',
      nested: { fullName: 'secret', keep: 1 },
      list: [{ text: 'secret' }, { keep: 2 }],
    }

    const stripped = stripPhiFields(payload)

    expect(stripped).toEqual({
      model: 'det.onnx',
      nested: { keep: 1 },
      list: [{}, { keep: 2 }],
    })
    // The original payload is untouched.
    expect(payload.nested.fullName).toBe('secret')
  })
})
