import { describe, expect, it } from 'vitest'

import {
  DIAGNOSTIC_FIELD_KEYS,
  isDiagnosticFieldKey,
  type DiagnosticsReport,
  type LayoutDiagnostics,
} from '@/domain/diagnostics/index.ts'

describe('DIAGNOSTIC_FIELD_KEYS', () => {
  it('lists the four target fields in report order', () => {
    expect(DIAGNOSTIC_FIELD_KEYS).toEqual([
      'fullName',
      'inpatientDays',
      'medicalHistory',
      'atrialFibrillationType',
    ])
  })
})

describe('isDiagnosticFieldKey', () => {
  it('accepts every known key', () => {
    for (const key of DIAGNOSTIC_FIELD_KEYS) {
      expect(isDiagnosticFieldKey(key)).toBe(true)
    }
  })

  it('rejects an unknown string', () => {
    expect(isDiagnosticFieldKey('diagnosis')).toBe(false)
  })

  it('rejects a non-string value', () => {
    expect(isDiagnosticFieldKey(42)).toBe(false)
    expect(isDiagnosticFieldKey(null)).toBe(false)
  })
})

describe('DiagnosticsReport', () => {
  it('carries the preprocessing mode of the run', () => {
    const report: DiagnosticsReport = {
      applicationVersion: '1.0.0',
      applicationCommit: 'abc1234',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: false,
      documents: [],
    }

    expect(report.preprocessingEnabled).toBe(false)
  })

  it('carries the commit the report was built from', () => {
    const report: DiagnosticsReport = {
      applicationVersion: '1.0.0',
      applicationCommit: 'abc1234',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      documents: [],
    }

    expect(report.applicationCommit).toBe('abc1234')
  })
})

describe('LayoutDiagnostics', () => {
  it('carries the selected mode and both the resulting and native structures', () => {
    const layout: LayoutDiagnostics = {
      mode: 'tesseract',
      effectiveMode: 'tesseract',
      hasNativeHierarchy: false,
      nativeLineCount: 0,
      resultingLineCount: 0,
      fallback: false,
      lines: [],
      paragraphs: [],
      nativeLines: [],
      nativeParagraphs: [],
      fallbackReason: null,
      lineBlocks: [],
      readingOrderText: '',
    }

    expect(layout.mode).toBe('tesseract')
    expect(layout.effectiveMode).toBe('tesseract')
    expect(layout.nativeLines).toEqual([])
    expect(layout.nativeParagraphs).toEqual([])
    expect(layout.fallbackReason).toBeNull()
  })
})
