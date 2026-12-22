import { describe, expect, it } from 'vitest'

import {
  defaultOCRPreprocessingDiagnosticsBuilder,
  mapPaddleOcrResultToOCRDocument,
  type PaddleOcrTextLine,
} from '../src/index.ts'

/**
 * A neutral OCR consumer scenario without a dedicated OCR Reader.
 *
 * Simulates an application-independent consumer (for example a future OCR
 * Reader) that only uses the package's public API: it maps a recognized line
 * into the neutral document and describes preprocessing with the neutral
 * diagnostics contract. It must work without importing the application and
 * without attaching any medical field.
 */

const line = (text: string): PaddleOcrTextLine => ({
  text,
  box: { x: 10, y: 20, width: 100, height: 20, score: 1 },
  confidence: 0.9,
})

describe('neutral OCR core consumer', () => {
  it('maps recognized lines into a neutral document without any subject field', () => {
    const document = mapPaddleOcrResultToOCRDocument([line('Иванов')], {
      width: 500,
      height: 700,
    })

    expect(document.imageWidth).toBe(500)
    expect(document.imageHeight).toBe(700)
    expect(document.text).toBe('Иванов')
    expect(document.blocks).toEqual([
      {
        id: 'block-0',
        text: 'Иванов',
        confidence: 90,
        bounds: { x: 10, y: 20, width: 100, height: 20 },
      },
    ])
    // No medical field leaks into a neutral mapping.
    expect(document.blocks[0]).not.toHaveProperty('prefixRetry')
    expect(document.blocks[0]).not.toHaveProperty('prefixRetrySkippedReason')
  })

  it('lets a consumer enrich a block without the package interpreting the evidence', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('48')],
      { width: 500, height: 700 },
      true,
      () => ({ applicationField: 'value' }),
    )

    expect(document.blocks[0]).toMatchObject({ text: '48', applicationField: 'value' })
  })

  it('never lets a conflicting enrichment overwrite the raw neutral fields', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('Иванов')],
      { width: 500, height: 700 },
      true,
      () => ({
        id: 'hijacked',
        text: 'переписанный',
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        confidence: 1,
        rotation: { angle: 1, length: 1, thickness: 1 },
        applicationField: 'value',
      }),
    )

    expect(document.blocks[0]).toEqual({
      id: 'block-0',
      text: 'Иванов',
      confidence: 90,
      bounds: { x: 10, y: 20, width: 100, height: 20 },
      applicationField: 'value',
    })
    expect(document.text).toBe('Иванов')
  })

  it('describes preprocessing with the neutral diagnostics contract', () => {
    const diagnostics = defaultOCRPreprocessingDiagnosticsBuilder(null, { enabled: false })

    expect(diagnostics.applied).toBe(false)
    expect(diagnostics.steps).toEqual(['preprocessing disabled'])
    expect(diagnostics).not.toHaveProperty('bottomInterfaceBand')
  })
})
