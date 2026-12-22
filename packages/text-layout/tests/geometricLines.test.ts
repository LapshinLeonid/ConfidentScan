import { describe, expect, it } from 'vitest'

import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'

import {
  MAX_SEPARATED_PAIRS,
  buildLines,
  nominalLineHeight,
  normalizeText,
  resolveLayoutOptions,
  type LineGroupingTrace,
  type TextLine,
} from '../src/index.ts'

/**
 * An application-specific extension of the neutral block.
 *
 * It stands in for the medical prefix-retry evidence: the point of the tests is
 * that the neutral geometric grouping keeps the concrete block type and the
 * original block objects, so an independent consumer never has to cast the
 * block back or read it from an untyped payload.
 */
interface EvidenceBlock extends TextBlock {
  readonly applicationEvidence?: string
}

/** Build a synthetic located block with a box and optional evidence. */
function block(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  applicationEvidence?: string,
): EvidenceBlock & { readonly bounds: TextBounds } {
  return {
    id,
    text,
    confidence: 90,
    bounds: { x, y, width, height },
    ...(applicationEvidence === undefined ? {} : { applicationEvidence }),
  }
}

/** Build a tilted located block from the left end of its baseline. */
function tiltedBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  length: number,
  thickness: number,
  angle: number,
): EvidenceBlock & { readonly bounds: TextBounds } {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const width = length * Math.abs(cos) + thickness * Math.abs(sin)
  const height = length * Math.abs(sin) + thickness * Math.abs(cos)
  const centerX = x + (length / 2) * cos
  const centerY = y + (length / 2) * sin

  return {
    id,
    text,
    confidence: 90,
    bounds: { x: centerX - width / 2, y: centerY - height / 2, width, height },
    rotation: { angle, length, thickness },
  }
}

const DEFAULT_OPTIONS = resolveLayoutOptions()

describe('buildLines', () => {
  it('groups side-by-side blocks into one line with spaces and original ids', () => {
    const lines = buildLines(
      [block('a', 'Анамнез', 10, 10, 100, 12), block('b', 'заболевания', 108, 10, 160, 12)],
      DEFAULT_OPTIONS,
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]?.text).toBe('Анамнез заболевания')
    expect(lines[0]?.blocks.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('preserves the concrete block type and the original block objects', () => {
    const first = block('a', 'Строка', 10, 10, 100, 12, 'kept')
    const second = block('b', 'текста', 108, 10, 80, 12, 'also-kept')
    const input = [first, second]

    const lines = buildLines<EvidenceBlock>(input, DEFAULT_OPTIONS)

    // Compile-time proof: the extended type survives without a cast.
    const line: TextLine<EvidenceBlock> = lines[0]!
    const evidence: string | undefined = line.blocks[0]?.applicationEvidence
    expect(evidence).toBe('kept')
    // The original objects are carried through unchanged.
    expect(line.blocks[0]).toBe(first)
    expect(line.blocks[1]).toBe(second)
  })

  it('does not mutate the input array', () => {
    const input = [
      block('bottom', 'Вторая', 10, 40, 100, 12),
      block('top', 'Первая', 10, 10, 100, 12),
    ]
    const snapshot = input.map((item) => item.id)

    buildLines(input, DEFAULT_OPTIONS)

    expect(input.map((item) => item.id)).toEqual(snapshot)
  })

  it('tolerates a small vertical deviation when grouping a line', () => {
    const lines = buildLines(
      [block('a', 'Первая', 10, 10, 100, 12), block('b', 'строка', 108, 13, 80, 12)],
      DEFAULT_OPTIONS,
    )

    expect(lines).toHaveLength(1)
  })

  it('separates blocks with a large horizontal gap into different lines', () => {
    const lines = buildLines(
      [block('a', 'Левая', 10, 10, 60, 12), block('b', 'Правая', 400, 10, 60, 12)],
      DEFAULT_OPTIONS,
    )

    expect(lines.map((line) => line.text)).toEqual(['Левая', 'Правая'])
  })

  it('separates overlapping full blocks with close centers into different lines', () => {
    const lines = buildLines(
      [
        block('a', 'Заключительный клинический диагноз', 20, 194, 900, 12),
        block('b', 'Анамнез заболевания', 20, 196, 250, 12),
      ],
      DEFAULT_OPTIONS,
    )

    expect(lines).toHaveLength(2)
  })

  it('keeps a near-duplicate block on the same line with the default neutral text comparison', () => {
    const lines = buildLines(
      [
        block('a', 'Анамнез заболевания', 10, 10, 250, 12),
        block('b', 'Анамнез заболевания', 11, 10.5, 249, 12),
      ],
      DEFAULT_OPTIONS,
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]?.blocks.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('records the rejected comparisons with their reasons in the capped trace', () => {
    const trace: LineGroupingTrace = { pairs: [], omitted: 0 }
    buildLines(
      [
        block('a', 'Первая строка', 200, 120, 500, 16),
        block('b', 'Вторая строка', 200, 126, 500, 16),
      ],
      DEFAULT_OPTIONS,
      {},
      trace,
    )

    expect(trace.pairs).toContainEqual(
      expect.objectContaining({
        blockId: 'b',
        draftBlockIds: ['a'],
        reason: 'horizontal-overlap',
        verticalLimit: 8,
      }),
    )
  })

  it('caps the recorded comparisons and counts the omitted ones', () => {
    // Every block sits at the same x, spaced 0.6 nominal heights apart, so each
    // block is rejected by the vertical offset against every earlier block and
    // stays within the near-comparison window for the three closest ones.
    const blocks = Array.from({ length: 700 }, (_, index) =>
      block(`b${index}`, `строка ${index}`, 0, index * 6, 100, 10),
    )
    const trace: LineGroupingTrace = { pairs: [], omitted: 0 }

    const lines = buildLines(blocks, DEFAULT_OPTIONS, {}, trace)

    expect(lines).toHaveLength(blocks.length)
    expect(trace.pairs).toHaveLength(MAX_SEPARATED_PAIRS)
    expect(trace.omitted).toBeGreaterThan(0)
    expect(trace.pairs[0]?.reason).toBe('vertical-offset')
  })

  it('ignores empty text when building the line text', () => {
    const lines = buildLines(
      [block('a', 'Слово', 10, 10, 100, 12), block('b', '   ', 108, 10, 40, 12)],
      DEFAULT_OPTIONS,
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]?.text).toBe('Слово')
  })

  it('measures a tilted block by its oriented thickness, not the inflated box', () => {
    const tilted = tiltedBlock('tilted', 'Наклон', 0, 100, 400, 14, -0.3)
    const lines = buildLines([tilted], DEFAULT_OPTIONS)

    expect(lines[0]?.bounds.height).toBe(14)
  })

  it('keeps the grouping stable when the document is scaled', () => {
    const base = [
      block('a', 'Первая', 10, 10, 100, 12),
      block('b', 'строка', 108, 10, 80, 12),
      block('c', 'Вторая', 10, 40, 100, 12),
    ]
    const scaled = base.map((item) =>
      block(
        item.id,
        item.text,
        item.bounds.x * 3,
        item.bounds.y * 3,
        item.bounds.width * 3,
        item.bounds.height * 3,
      ),
    )

    const groupIds = (lines: TextLine[]) => lines.map((line) => line.blocks.map((item) => item.id))
    expect(groupIds(buildLines(scaled, DEFAULT_OPTIONS))).toEqual(
      groupIds(buildLines(base, DEFAULT_OPTIONS)),
    )
  })

  it('handles degenerate boxes without crashing', () => {
    const lines = buildLines(
      [block('a', 'Текст', 0, 0, 0, 0), block('b', 'текст', 0, 0, 0, 0)],
      DEFAULT_OPTIONS,
    )

    expect(lines.length).toBeGreaterThan(0)
  })
})

describe('nominalLineHeight', () => {
  it('uses the narrow blocks and falls back to the median of every block', () => {
    const narrow = [
      block('a', 'текст', 0, 0, 50, 12),
      block('b', 'текст', 0, 20, 60, 12),
      // A long tilted box inflates its height and must not raise the estimate.
      block('long', 'длинная строка', 0, 40, 900, 60),
    ]
    expect(nominalLineHeight(narrow)).toBe(12)

    const wideOnly = [block('wide', 'строка', 0, 0, 900, 40)]
    expect(nominalLineHeight(wideOnly)).toBe(40)
  })

  it('falls back to one for an empty document and for blocks without height', () => {
    expect(nominalLineHeight([])).toBe(1)
    expect(nominalLineHeight([block('flat', 'текст', 0, 0, 100, 0)])).toBe(1)
  })
})

describe('neutral text comparison', () => {
  it('folds case and whitespace but keeps a documented ordinary comparison', () => {
    expect(normalizeText('  Анамнез   заболевания ')).toBe('анамнез заболевания')
  })

  it('does not require a domain normalizer, but accepts one as an injected policy', () => {
    // Two blocks whose recognized text only differs by a Latin homoglyph. The
    // neutral comparison does not fold it, so the blocks are not near-duplicates
    // and the horizontal-overlap guard keeps them apart.
    const neutral = buildLines(
      [
        block('a', 'Анамнез заболевания', 10, 10, 250, 12),
        block('b', 'Анамнeз заболевания', 11, 10.5, 249, 12),
      ],
      DEFAULT_OPTIONS,
    )
    expect(neutral).toHaveLength(2)

    // A consumer that needs the stronger equivalence injects its own narrow,
    // typed normalizer (here a stand-in for the medical OCR folding). The blocks
    // then compare as the same line and stay together.
    const folded = buildLines(
      [
        block('a', 'Анамнез заболевания', 10, 10, 250, 12),
        block('b', 'Анамнeз заболевания', 11, 10.5, 249, 12),
      ],
      DEFAULT_OPTIONS,
      {
        normalizeText: (text) =>
          text.toLowerCase().replace(/e/gu, 'е').replace(/\s+/gu, ' ').trim(),
      },
    )
    expect(folded).toHaveLength(1)
  })
})
