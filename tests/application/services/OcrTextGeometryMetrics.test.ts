import { describe, expect, it } from 'vitest'

import {
  LONG_BLOCK_MIN_ASPECT_RATIO,
  LONG_BLOCK_MIN_CHARACTERS,
  SMALL_THICKNESS_MAX_PX,
  effectiveLayoutBlocks,
  summarizeLineGeometry,
} from '@/application/services/OcrTextGeometryMetrics.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

/**
 * Unit coverage for the source-text geometry statistic.
 *
 * The statistic is a diagnostic measurement over ready OCR blocks: it must
 * distinguish an axis-aligned block from a rotated one, prefer the oriented
 * geometry when it is usable, fall back to the bounding box otherwise, ignore
 * unusable geometry without fabricating zeroes, and never rescale the source
 * coordinates.
 */

/** A 20-code-point text so a block qualifies as a long block. */
const LONG_TEXT = 'а'.repeat(LONG_BLOCK_MIN_CHARACTERS)

/** Build an axis-aligned text block. */
function block(
  id: string,
  options: {
    readonly text?: string
    readonly confidence?: number
    readonly bounds?: TextBlock['bounds']
    readonly rotation?: TextBlock['rotation']
  },
): TextBlock {
  return {
    id,
    text: options.text ?? LONG_TEXT,
    ...(options.confidence === undefined ? {} : { confidence: options.confidence }),
    ...(options.bounds === undefined ? {} : { bounds: options.bounds }),
    ...(options.rotation === undefined ? {} : { rotation: options.rotation }),
  }
}

describe('summarizeLineGeometry', () => {
  it('reports every aggregate as missing for an empty set', () => {
    const summary = summarizeLineGeometry([])

    expect(summary).toEqual({
      totalBlocks: 0,
      eligibleCount: 0,
      medianThicknessPx: null,
      p10ThicknessPx: null,
      medianLengthPerRecognizedCharacterPx: null,
      smallThicknessCount: 0,
      validConfidenceCount: 0,
      medianConfidence: null,
    })
  })

  it('measures an axis-aligned long block from its bounding box', () => {
    const summary = summarizeLineGeometry([
      block('a', {
        confidence: 90,
        bounds: { x: 10, y: 20, width: 200, height: 20 },
      }),
    ])

    expect(summary.totalBlocks).toBe(1)
    expect(summary.eligibleCount).toBe(1)
    expect(summary.medianThicknessPx).toBe(20)
    expect(summary.p10ThicknessPx).toBe(20)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(10)
    expect(summary.smallThicknessCount).toBe(0)
    expect(summary.validConfidenceCount).toBe(1)
    expect(summary.medianConfidence).toBe(90)
  })

  it('prefers the oriented geometry of a rotated block over its inflated box', () => {
    // The axis-aligned box is inflated by the tilt, but the true oriented
    // thickness is small, so the statistic must use the rotation.
    const summary = summarizeLineGeometry([
      block('rotated', {
        confidence: 80,
        bounds: { x: 0, y: 0, width: 600, height: 120 },
        rotation: { angle: 0.2, length: 400, thickness: 12 },
      }),
    ])

    expect(summary.medianThicknessPx).toBe(12)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(20)
    expect(summary.smallThicknessCount).toBe(1)
  })

  it('falls back to the bounding box when the rotation is absent', () => {
    const summary = summarizeLineGeometry([
      block('flat', { bounds: { x: 0, y: 0, width: 400, height: 40 } }),
    ])

    // The inflated height is used as the thickness because no rotation exists.
    expect(summary.medianThicknessPx).toBe(40)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(20)
  })

  it('never rescales the source-scale coordinates', () => {
    // The block coordinates are already in the source-scale canonical pixel
    // system; a preprocessing scale must not divide them a second time.
    const summary = summarizeLineGeometry([
      block('scaled', {
        bounds: { x: 0, y: 0, width: 200, height: 20 },
        rotation: { angle: 0, length: 200, thickness: 20 },
      }),
    ])

    expect(summary.medianThicknessPx).toBe(20)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(10)
  })

  it('ignores a block whose rotation is unusable and uses its bounding box', () => {
    const summary = summarizeLineGeometry([
      block('bad-rotation', {
        bounds: { x: 0, y: 0, width: 200, height: 20 },
        rotation: { angle: Number.NaN, length: 200, thickness: 20 },
      }),
    ])

    expect(summary.eligibleCount).toBe(1)
    expect(summary.medianThicknessPx).toBe(20)
  })

  it('skips an unusable bounding box without fabricating a measurement', () => {
    const summary = summarizeLineGeometry([
      block('zero-width', { confidence: 70, bounds: { x: 0, y: 0, width: 0, height: 20 } }),
      block('negative-height', {
        confidence: 70,
        bounds: { x: 0, y: 0, width: 200, height: -5 },
      }),
      block('nan', { confidence: 70, bounds: { x: Number.NaN, y: 0, width: 200, height: 20 } }),
    ])

    expect(summary.totalBlocks).toBe(3)
    expect(summary.eligibleCount).toBe(0)
    expect(summary.medianThicknessPx).toBeNull()
    expect(summary.p10ThicknessPx).toBeNull()
    expect(summary.medianLengthPerRecognizedCharacterPx).toBeNull()
    // The valid confidences are still aggregated even though no thickness was.
    expect(summary.validConfidenceCount).toBe(3)
    expect(summary.medianConfidence).toBe(70)
  })

  it('excludes a block that is not long enough', () => {
    const summary = summarizeLineGeometry([
      block('short-aspect', { bounds: { x: 0, y: 0, width: 140, height: 20 } }),
      block('short-text', { text: 'а'.repeat(19), bounds: { x: 0, y: 0, width: 200, height: 20 } }),
    ])

    expect(summary.totalBlocks).toBe(2)
    expect(summary.eligibleCount).toBe(0)
  })

  it('accepts a block exactly at the aspect and length boundaries', () => {
    const summary = summarizeLineGeometry([
      block('boundary', {
        text: 'а'.repeat(LONG_BLOCK_MIN_CHARACTERS),
        bounds: { x: 0, y: 0, width: LONG_BLOCK_MIN_ASPECT_RATIO * 10, height: 10 },
      }),
    ])

    expect(summary.eligibleCount).toBe(1)
    expect(summary.medianThicknessPx).toBe(10)
  })

  it('does not fabricate a confidence for a block that reports none', () => {
    const summary = summarizeLineGeometry([
      block('with', { confidence: 60, bounds: { x: 0, y: 0, width: 200, height: 20 } }),
      block('without', { bounds: { x: 0, y: 0, width: 200, height: 20 } }),
    ])

    expect(summary.totalBlocks).toBe(2)
    expect(summary.validConfidenceCount).toBe(1)
    expect(summary.medianConfidence).toBe(60)
  })

  it('rejects a confidence outside the valid range', () => {
    const summary = summarizeLineGeometry([
      block('low', { confidence: -1, bounds: { x: 0, y: 0, width: 200, height: 20 } }),
      block('high', { confidence: 101, bounds: { x: 0, y: 0, width: 200, height: 20 } }),
      block('infinite', {
        confidence: Number.POSITIVE_INFINITY,
        bounds: { x: 0, y: 0, width: 200, height: 20 },
      }),
      block('ok', { confidence: 55, bounds: { x: 0, y: 0, width: 200, height: 20 } }),
    ])

    expect(summary.validConfidenceCount).toBe(1)
    expect(summary.medianConfidence).toBe(55)
  })

  it('counts Unicode code points rather than UTF-16 units', () => {
    // 19 BMP code points plus one astral code point is 20 code points but 21
    // UTF-16 units, so a naive length would wrongly reject the block.
    const text = 'а'.repeat(19) + '😀'
    expect(text.length).toBeGreaterThan(LONG_BLOCK_MIN_CHARACTERS)
    expect(Array.from(text).length).toBe(LONG_BLOCK_MIN_CHARACTERS)

    const summary = summarizeLineGeometry([
      block('unicode', { text, bounds: { x: 0, y: 0, width: 200, height: 20 } }),
    ])

    expect(summary.eligibleCount).toBe(1)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(10)
  })

  it('averages the two central values for an even median', () => {
    const summary = summarizeLineGeometry([
      block('t10', { bounds: { x: 0, y: 0, width: 80, height: 10 } }),
      block('t30', { bounds: { x: 0, y: 0, width: 240, height: 30 } }),
    ])

    expect(summary.medianThicknessPx).toBe(20)
    expect(summary.medianLengthPerRecognizedCharacterPx).toBe(8)
  })

  it('takes the central value for an odd median', () => {
    const summary = summarizeLineGeometry([
      block('t10', { bounds: { x: 0, y: 0, width: 80, height: 10 } }),
      block('t20', { bounds: { x: 0, y: 0, width: 160, height: 20 } }),
      block('t30', { bounds: { x: 0, y: 0, width: 240, height: 30 } }),
    ])

    expect(summary.medianThicknessPx).toBe(20)
  })

  it('uses the nearest-rank p10 and counts the small blocks', () => {
    const blocks = Array.from({ length: 20 }, (_value, index) =>
      block(`t${index + 1}`, {
        bounds: { x: 0, y: 0, width: (index + 1) * LONG_BLOCK_MIN_ASPECT_RATIO, height: index + 1 },
      }),
    )
    const summary = summarizeLineGeometry(blocks)

    // ceil(0.1 * 20) = 2 -> the second smallest thickness, which is 2 px.
    expect(summary.p10ThicknessPx).toBe(2)
    // Thicknesses 1..16 are at or below the small bound.
    expect(summary.smallThicknessCount).toBe(SMALL_THICKNESS_MAX_PX)
  })

  it('keeps the smallest observation as the p10 for a tiny sample', () => {
    const summary = summarizeLineGeometry([
      block('a', { bounds: { x: 0, y: 0, width: 160, height: 20 } }),
      block('b', { bounds: { x: 0, y: 0, width: 160, height: 30 } }),
    ])

    expect(summary.p10ThicknessPx).toBe(20)
  })
})

describe('effectiveLayoutBlocks', () => {
  /** Build a line that references the given source blocks. */
  function line(order: number, blocks: readonly TextBlock[]): TextLine {
    return {
      text: blocks.map((entry) => entry.text).join(' '),
      bounds: { x: 0, y: order, width: 100, height: 10 },
      order,
      blocks,
    }
  }

  it('collects the unique source blocks of the lines in first-seen order', () => {
    const first = block('a', { bounds: { x: 0, y: 0, width: 200, height: 20 } })
    const second = block('b', { bounds: { x: 0, y: 0, width: 200, height: 20 } })

    const result = effectiveLayoutBlocks([line(0, [first]), line(1, [second])])

    expect(result.map((entry) => entry.id)).toEqual(['a', 'b'])
  })

  it('counts a block referenced by several lines only once', () => {
    const shared = block('shared', { bounds: { x: 0, y: 0, width: 200, height: 20 } })
    const extra = block('extra', { bounds: { x: 0, y: 0, width: 200, height: 20 } })

    const result = effectiveLayoutBlocks([line(0, [shared, extra]), line(1, [shared])])

    expect(result).toHaveLength(2)
    expect(result.map((entry) => entry.id)).toEqual(['shared', 'extra'])
  })

  it('does not inflate the summary through duplicate identifiers', () => {
    const shared = block('shared', { bounds: { x: 0, y: 0, width: 200, height: 20 } })

    const result = effectiveLayoutBlocks([line(0, [shared]), line(1, [shared])])
    const summary = summarizeLineGeometry(result)

    expect(summary.totalBlocks).toBe(1)
    expect(summary.eligibleCount).toBe(1)
  })
})
