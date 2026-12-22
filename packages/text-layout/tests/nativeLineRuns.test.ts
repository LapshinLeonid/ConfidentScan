import { describe, expect, it } from 'vitest'

import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'

import { splitNativeLineRuns, unionBounds, type TextLine } from '../src/index.ts'

/** Build a word-level OCR block with explicit geometry and confidence. */
function word(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  confidence: number | undefined = 90,
): TextBlock {
  return { id, text, confidence, bounds: { x, y, width, height } }
}

/** Cover the blocks with a bounding box. */
function boundsOf(blocks: readonly TextBlock[]): TextBounds {
  return unionBounds(blocks.flatMap((block) => (block.bounds ? [block.bounds] : [])))
}

/** Build a native line from its text and blocks. */
function nativeLine(text: string, blocks: readonly TextBlock[], id = 'nl0'): TextLine {
  return { text, bounds: boundsOf(blocks), order: 0, blocks, nativeLineId: id }
}

/** Multiply the geometry of a block by a scale factor. */
function scaleBlock(block: TextBlock, factor: number): TextBlock {
  const bounds = block.bounds
  return {
    ...block,
    bounds: bounds
      ? {
          x: bounds.x * factor,
          y: bounds.y * factor,
          width: bounds.width * factor,
          height: bounds.height * factor,
        }
      : undefined,
  }
}

/** The five blocks of the «Сведения о пациенте: Т НС”» defect line. */
function defectBlocks(): TextBlock[] {
  return [
    word('block-88', 'Сведения', 22, 10, 107.5, 22, 94),
    word('block-89', 'о', 137.5, 10, 11.5, 11.5, 92),
    word('block-90', 'пациенте:', 157, 10, 100, 17.5, 92),
    word('block-91', 'Т', 767, 10, 9, 24.5, 88),
    word('block-92', 'НС”', 1173, 10, 49, 26, 3),
  ]
}

describe('splitNativeLineRuns', () => {
  it('splits a native line into runs at the large gaps', () => {
    const blocks = defectBlocks()
    const line = nativeLine('Сведения о пациенте: Т НС”', blocks)

    const runs = splitNativeLineRuns(line)

    expect(runs.map((run) => run.text)).toEqual(['Сведения о пациенте:', 'Т', 'НС”'])
    expect(runs.map((run) => run.blockIds)).toEqual([
      ['block-88', 'block-89', 'block-90'],
      ['block-91'],
      ['block-92'],
    ])
    expect(runs.map((run) => run.leadingGap)).toEqual([0, 510, 397])
    expect(runs.map((run) => run.trailingGap)).toEqual([510, 397, 0])
    expect(runs.map((run) => run.threshold)).toEqual([88, 88, 88])
    expect(runs[0]?.bounds).toEqual(boundsOf(blocks.slice(0, 3)))
    expect(runs.map((run) => run.confidence)).toEqual([92, 88, 3])
  })

  it('keeps the split identical under proportional scaling', () => {
    const line = nativeLine(
      'Сведения о пациенте: Т НС”',
      defectBlocks().map((block) => scaleBlock(block, 2)),
    )

    const runs = splitNativeLineRuns(line)

    expect(runs.map((run) => run.text)).toEqual(['Сведения о пациенте:', 'Т', 'НС”'])
    expect(runs.map((run) => run.threshold)).toEqual([176, 176, 176])
    expect(runs.map((run) => run.trailingGap)).toEqual([1020, 794, 0])
  })

  it('returns no split for a line without a native identifier', () => {
    const blocks = defectBlocks()
    const line: TextLine = {
      text: 'Сведения о пациенте: Т НС”',
      bounds: boundsOf(blocks),
      order: 0,
      blocks,
    }

    expect(splitNativeLineRuns(line)).toEqual([])
  })

  it('returns no split when the block texts do not reproduce the line text', () => {
    const line = nativeLine('Сведения о пациенте:', defectBlocks())

    expect(splitNativeLineRuns(line)).toEqual([])
  })

  it('returns no split when a block carries no coordinates', () => {
    const blocks: TextBlock[] = [
      word('a', 'Сведения', 10, 10, 100, 20),
      { id: 'b', text: 'о' },
      word('c', 'пациенте:', 900, 10, 100, 20),
    ]
    const line = nativeLine('Сведения о пациенте:', blocks)

    expect(splitNativeLineRuns(line)).toEqual([])
  })

  it('returns no split when the blocks are spaced within the threshold', () => {
    const blocks = [
      word('a', 'Сведения', 10, 10, 100, 20),
      word('b', 'о', 130, 10, 12, 20),
      word('c', 'пациенте:', 160, 10, 100, 20),
    ]
    const line = nativeLine('Сведения о пациенте:', blocks)

    expect(splitNativeLineRuns(line)).toEqual([])
  })

  it('returns no split when a block has a degenerate size or empty text', () => {
    const degenerate = nativeLine('Сведения о пациенте:', [
      word('a', 'Сведения', 10, 10, 100, 20),
      word('b', 'о', 900, 10, 0, 20),
      word('c', 'пациенте:', 1100, 10, 100, 20),
    ])
    const empty = nativeLine('Сведения о пациенте:', [
      word('a', 'Сведения', 10, 10, 100, 20),
      word('b', '   ', 900, 10, 12, 20),
      word('c', 'пациенте:', 1100, 10, 100, 20),
    ])

    expect(splitNativeLineRuns(degenerate)).toEqual([])
    expect(splitNativeLineRuns(empty)).toEqual([])
  })

  it('returns no split when the left-to-right order is ambiguous', () => {
    const blocks = [
      word('a', 'Сведения', 10, 10, 100, 20),
      word('b', 'о', 10, 10, 12, 20),
      word('c', 'пациенте:', 900, 10, 100, 20),
    ]
    const line = nativeLine('Сведения о пациенте:', blocks)

    expect(splitNativeLineRuns(line)).toEqual([])
  })

  it('does not mutate the input line', () => {
    const blocks = defectBlocks()
    const line = nativeLine('Сведения о пациенте: Т НС”', blocks)
    const snapshot = JSON.parse(JSON.stringify(line)) as unknown

    splitNativeLineRuns(line)

    expect(JSON.parse(JSON.stringify(line))).toEqual(snapshot)
  })
})
