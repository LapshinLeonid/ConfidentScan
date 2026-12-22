import { describe, expect, it } from 'vitest'

import type {
  OCRNativeBlock,
  OCRNativeLine,
  OCRNativeParagraph,
  OCRNativeStructure,
  TextBlock,
  TextBounds,
} from '@confidentscan/ocr-core'

import {
  assignBlocksToNativeLines,
  bestNativeLine,
  buildNativeLayout,
  resolveNativeLayout,
  unionBounds,
  type LocatedTextBlock,
} from '../src/index.ts'

/** An application-specific extension of the neutral block. */
interface EvidenceBlock extends TextBlock {
  readonly applicationEvidence?: string
}

/** Build a synthetic located block with optional evidence. */
function block(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  applicationEvidence?: string,
): LocatedTextBlock<EvidenceBlock> {
  return {
    id,
    text,
    confidence: 90,
    bounds: { x, y, width, height },
    ...(applicationEvidence === undefined ? {} : { applicationEvidence }),
  }
}

/** Build a native line with the given box and text. */
function nativeLine(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  order = 0,
): OCRNativeLine {
  return { id, text, order, confidence: 90, bounds: { x, y, width, height } }
}

/** Build a native paragraph from its lines. */
function nativeParagraph(
  id: string,
  lines: readonly OCRNativeLine[],
  order = 0,
): OCRNativeParagraph {
  return {
    id,
    text: lines.map((line) => line.text).join('\n'),
    order,
    confidence: 90,
    bounds: unionBounds(lines.map((line) => line.bounds)),
    lines,
  }
}

/** Build a native block from its paragraphs. */
function nativeBlock(
  id: string,
  paragraphs: readonly OCRNativeParagraph[],
  order = 0,
): OCRNativeBlock {
  return {
    id,
    text: paragraphs.map((paragraph) => paragraph.text).join('\n'),
    order,
    confidence: 90,
    bounds: unionBounds(paragraphs.map((paragraph) => paragraph.bounds)),
    paragraphs,
  }
}

/** Wrap native blocks into a native structure. */
function nativeStructure(blocks: readonly OCRNativeBlock[]): OCRNativeStructure {
  return { blocks }
}

describe('buildNativeLayout', () => {
  it('builds lines and paragraphs preserving text, bounds, order and native ids', () => {
    const first = nativeLine('nl1', 'Первая строка', 10, 10, 200, 12, 0)
    const second = nativeLine('nl2', 'Вторая строка', 10, 40, 200, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb1', [nativeParagraph('np1', [first, second])]),
    ])

    const layout = buildNativeLayout<EvidenceBlock>(structure, [])

    expect(layout).not.toBeNull()
    expect(layout?.lines.map((line) => line.text)).toEqual(['Первая строка', 'Вторая строка'])
    expect(layout?.lines.map((line) => line.nativeLineId)).toEqual(['nl1', 'nl2'])
    expect(layout?.lines.map((line) => line.order)).toEqual([0, 1])
    expect(layout?.lines[0]?.bounds).toEqual({ x: 10, y: 10, width: 200, height: 12 })
    expect(layout?.paragraphs).toHaveLength(1)
    expect(layout?.paragraphs[0]?.text).toBe('Первая строка\nВторая строка')
    expect(layout?.paragraphs[0]?.bounds).toEqual({ x: 10, y: 10, width: 200, height: 42 })
    expect(layout?.paragraphs[0]?.order).toBe(0)
  })

  it('preserves the native reading order even when it differs from the geometric order', () => {
    const right = nativeLine('nr', 'Правая колонка', 400, 10, 100, 12, 0)
    const left = nativeLine('nl', 'Левая колонка', 10, 10, 100, 12, 1)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [right, left])])])

    const layout = buildNativeLayout<EvidenceBlock>(structure, [])

    expect(layout?.lines.map((line) => line.text)).toEqual(['Правая колонка', 'Левая колонка'])
  })

  it('attaches each flat block to the line with the largest intersection area', () => {
    const first = nativeLine('nl1', 'Первая', 0, 0, 100, 20, 0)
    const second = nativeLine('nl2', 'Вторая', 0, 40, 100, 20, 1)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [first, second])])])
    const inside = block('b1', 'Первая', 10, 2, 40, 16, 'kept')
    // Mostly inside the second line, only a small sliver inside the first.
    const straddling = block('b2', 'Вторая', 10, 38, 40, 16)

    const layout = buildNativeLayout(structure, [inside, straddling])

    expect(layout?.lines[0]?.blocks.map((item) => item.id)).toEqual(['b1'])
    expect(layout?.lines[1]?.blocks.map((item) => item.id)).toEqual(['b2'])
    // The concrete block type and the original object survive.
    expect(layout?.lines[0]?.blocks[0]).toBe(inside)
    expect(layout?.lines[0]?.blocks[0]?.applicationEvidence).toBe('kept')
  })

  it('orders the words of a line left to right', () => {
    const line = nativeLine('nl', 'слово два', 0, 0, 100, 20, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    const layout = buildNativeLayout(structure, [
      block('right', 'два', 60, 2, 30, 16),
      block('left', 'слово', 10, 2, 40, 16),
    ])

    expect(layout?.lines[0]?.blocks.map((item) => item.id)).toEqual(['left', 'right'])
  })

  it('excludes a block that overlaps no native line', () => {
    const line = nativeLine('nl', 'Текст', 0, 0, 100, 20, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    const layout = buildNativeLayout(structure, [block('far', 'далеко', 500, 500, 40, 16)])

    expect(layout?.lines[0]?.blocks).toEqual([])
  })

  it('keeps an empty block list for a native line without words', () => {
    const withWords = nativeLine('n1', 'Слова', 10, 10, 100, 12, 0)
    const withoutWords = nativeLine('n2', 'Без слов', 10, 40, 100, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb', [nativeParagraph('np', [withWords, withoutWords])]),
    ])

    const layout = buildNativeLayout(structure, [block('b', 'Слова', 10, 10, 100, 12)])

    expect(layout?.lines[0]?.blocks.map((item) => item.id)).toEqual(['b'])
    expect(layout?.lines[1]?.blocks).toEqual([])
  })

  it('skips a native paragraph without lines', () => {
    const line = nativeLine('n1', 'Текст', 10, 10, 100, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb', [nativeParagraph('np0', [], 0), nativeParagraph('np1', [line], 1)]),
    ])

    const layout = buildNativeLayout(structure, [])

    expect(layout?.paragraphs).toHaveLength(1)
    expect(layout?.paragraphs[0]?.text).toBe('Текст')
  })

  it('handles degenerate native bounds without crashing', () => {
    const degenerate = nativeLine('n', 'Текст', 0, 0, 0, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [degenerate])])])

    const layout = buildNativeLayout(structure, [block('b', 'Текст', 0, 0, 0, 0)])

    expect(layout?.lines).toHaveLength(1)
    expect(layout?.lines[0]?.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  })

  it('returns null for an empty native structure', () => {
    expect(buildNativeLayout(nativeStructure([]), [])).toBeNull()
  })
})

describe('resolveNativeLayout', () => {
  it('resolves the native layout in tesseract mode', () => {
    const line = nativeLine('nl', 'Текст', 0, 0, 100, 20, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    expect(
      resolveNativeLayout({ mode: 'tesseract', nativeStructure: structure, blocks: [] }),
    ).not.toBeNull()
  })

  it('falls back to the geometric path outside tesseract mode or without a structure', () => {
    const line = nativeLine('nl', 'Текст', 0, 0, 100, 20, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    expect(
      resolveNativeLayout({ mode: 'geometric', nativeStructure: structure, blocks: [] }),
    ).toBeNull()
    expect(resolveNativeLayout({ mode: 'tesseract', blocks: [] })).toBeNull()
    expect(
      resolveNativeLayout({ mode: 'tesseract', nativeStructure: nativeStructure([]), blocks: [] }),
    ).toBeNull()
  })

  it('defaults to the native mode when none is requested', () => {
    const line = nativeLine('nl', 'Текст', 0, 0, 100, 20, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    expect(resolveNativeLayout({ nativeStructure: structure, blocks: [] })).not.toBeNull()
  })
})

describe('assignBlocksToNativeLines and bestNativeLine', () => {
  it('assigns by the largest intersection and leaves unmatched blocks unassigned', () => {
    const lines = [nativeLine('a', 'a', 0, 0, 100, 20), nativeLine('b', 'b', 0, 40, 100, 20)]
    const near = block('near', 'a', 10, 2, 40, 16)
    const far = block('far', 'x', 900, 900, 20, 20)

    const assigned = assignBlocksToNativeLines(lines, [near, far])

    expect(assigned.get('a')?.map((item) => item.id)).toEqual(['near'])
    expect(assigned.get('b')).toEqual([])
  })

  it('picks the best-overlapping line and returns null when nothing overlaps', () => {
    const lines = [nativeLine('a', 'a', 0, 0, 100, 20), nativeLine('b', 'b', 0, 40, 100, 20)]
    const bounds: TextBounds = { x: 10, y: 42, width: 40, height: 16 }

    expect(bestNativeLine(bounds, lines)?.id).toBe('b')
    expect(bestNativeLine({ x: 900, y: 900, width: 10, height: 10 }, lines)).toBeNull()
  })
})
