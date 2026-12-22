import { describe, expect, it } from 'vitest'

import { mapPaddleOcrResultToOCRDocument } from '@confidentscan/ocr-core'
import type { PaddleOcrTextLine } from '@confidentscan/ocr-core'

const line = (
  text: string,
  box: { x: number; y: number; width: number; height: number },
  confidence?: number,
): PaddleOcrTextLine =>
  confidence === undefined
    ? { text, box: { ...box, score: 1 } }
    : { text, box: { ...box, score: 1 }, confidence }

describe('mapPaddleOcrResultToOCRDocument', () => {
  it('builds one block per line and joins the text with newlines', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [
        line('Первая строка', { x: 10, y: 20, width: 100, height: 20 }, 0.9),
        line('Second line', { x: 10, y: 50, width: 120, height: 20 }, 0.8),
      ],
      { width: 500, height: 700 },
    )

    expect(document.imageWidth).toBe(500)
    expect(document.imageHeight).toBe(700)
    expect(document.text).toBe('Первая строка\nSecond line')
    expect(document.blocks).toEqual([
      {
        id: 'block-0',
        text: 'Первая строка',
        confidence: 90,
        bounds: { x: 10, y: 20, width: 100, height: 20 },
      },
      {
        id: 'block-1',
        text: 'Second line',
        confidence: 80,
        bounds: { x: 10, y: 50, width: 120, height: 20 },
      },
    ])
    expect(document.nativeStructure).toBeUndefined()
  })

  it('leaves the confidence absent when the line has none', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('текст', { x: 0, y: 0, width: 10, height: 10 })],
      { width: 100, height: 100 },
    )

    expect(document.blocks[0]?.confidence).toBeUndefined()
  })

  it('carries the oriented geometry of a slanted line into the block', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [
        {
          text: 'наклонная строка',
          confidence: 0.9,
          box: {
            x: 10,
            y: 20,
            width: 100,
            height: 30,
            score: 1,
            rotation: { angle: 0.2, length: 100, thickness: 20 },
          },
        },
      ],
      { width: 500, height: 700 },
    )

    expect(document.blocks[0]?.bounds).toEqual({ x: 10, y: 20, width: 100, height: 30 })
    expect(document.blocks[0]?.rotation).toEqual({ angle: 0.2, length: 100, thickness: 20 })
  })

  it('drops a rotation that cannot describe a line', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [
        {
          text: 'текст',
          box: {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            score: 1,
            rotation: { angle: 0.2, length: 10, thickness: 0 },
          },
        },
      ],
      { width: 100, height: 100 },
    )

    expect(document.blocks[0]?.rotation).toBeUndefined()
  })

  it('clamps negative coordinates to zero', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('текст', { x: -5, y: -5, width: -1, height: -1 })],
      { width: 100, height: 100 },
    )

    expect(document.blocks[0]?.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  })

  it('clamps a box that extends past the right and bottom edges to the page', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('текст', { x: 80, y: 90, width: 60, height: 40 })],
      { width: 100, height: 100 },
    )

    expect(document.blocks[0]?.bounds).toEqual({ x: 80, y: 90, width: 20, height: 10 })
  })

  it('produces an empty document for an empty result', () => {
    const document = mapPaddleOcrResultToOCRDocument([], { width: 10, height: 10 })

    expect(document.text).toBe('')
    expect(document.blocks).toEqual([])
  })

  it('adds an allowed enrichment field without replacing the neutral ones', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('строка', { x: 1, y: 2, width: 3, height: 4 }, 0.9)],
      { width: 100, height: 100 },
      true,
      () => ({ applicationField: 'value' }),
    )

    expect(document.blocks[0]).toMatchObject({
      id: 'block-0',
      text: 'строка',
      confidence: 90,
      bounds: { x: 1, y: 2, width: 3, height: 4 },
      applicationField: 'value',
    })
  })

  it('never lets an enrichment overwrite the raw recognition', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [
        {
          text: 'исходный текст',
          confidence: 0.9,
          box: {
            x: 10,
            y: 20,
            width: 30,
            height: 40,
            score: 1,
            rotation: { angle: 0.1, length: 30, thickness: 10 },
          },
        },
      ],
      { width: 200, height: 200 },
      true,
      () => ({
        id: 'hijacked',
        text: 'переписанный',
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        confidence: 1,
        rotation: { angle: 9, length: 9, thickness: 9 },
        prefixRetry: { status: 'confirmed', crops: [] },
      }),
    )

    const block = document.blocks[0] as
      (Record<string, unknown> & { readonly prefixRetry?: unknown }) | undefined
    expect(block?.id).toBe('block-0')
    expect(block?.text).toBe('исходный текст')
    expect(block?.bounds).toEqual({ x: 10, y: 20, width: 30, height: 40 })
    expect(block?.confidence).toBe(90)
    expect(block?.rotation).toEqual({ angle: 0.1, length: 30, thickness: 10 })
    // An allowed field next to the reserved ones is still attached.
    expect(block?.prefixRetry).toEqual({ status: 'confirmed', crops: [] })
    // The full document text is derived from the untouched blocks.
    expect(document.text).toBe('исходный текст')
  })

  it('does not introduce a neutral field the engine left absent', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('без уверенности', { x: 0, y: 0, width: 10, height: 10 })],
      { width: 100, height: 100 },
      true,
      () => ({ confidence: 100, bounds: undefined, extra: 1 }),
    )

    const block = document.blocks[0] as
      (Record<string, unknown> & { readonly confidence?: unknown }) | undefined
    expect(block?.confidence).toBeUndefined()
    expect(block?.bounds).toEqual({ x: 0, y: 0, width: 10, height: 10 })
    expect(block?.extra).toBe(1)
  })

  it('ignores a non-object enrichment that crossed an untyped boundary', () => {
    const document = mapPaddleOcrResultToOCRDocument(
      [line('текст', { x: 0, y: 0, width: 10, height: 10 })],
      { width: 100, height: 100 },
      true,
      () => 'not-a-record' as unknown as Record<string, unknown>,
    )

    expect(document.blocks[0]).toEqual({
      id: 'block-0',
      text: 'текст',
      bounds: { x: 0, y: 0, width: 10, height: 10 },
    })
  })
})
