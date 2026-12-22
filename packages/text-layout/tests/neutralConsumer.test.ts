import { describe, expect, it } from 'vitest'

import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'

import {
  detectTiltedFlow,
  estimateColumnLeft,
  horizontalGap,
  layoutBounds,
  orderByFlow,
  orderLines,
  projectedCenterY,
  unionBounds,
  verticalGap,
  verticalOverlapRatio,
  type TextLine,
  type TextParagraph,
} from '../src/index.ts'

/**
 * An application-specific extension of the neutral block.
 *
 * It stands in for the medical prefix-retry evidence: the point of the test is
 * that the neutral layout keeps the concrete block type statically, so an
 * independent consumer never has to cast the block back or read it from an
 * untyped payload.
 */
interface ApplicationTextBlock extends TextBlock {
  readonly applicationEvidence?: string
}

/** Build a synthetic block with a box and optional baseline angle. */
function block(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  angle?: number,
): ApplicationTextBlock {
  return {
    id,
    text: id,
    confidence: 90,
    bounds: { x, y, width, height },
    ...(angle === undefined ? {} : { rotation: { angle, length: width, thickness: height } }),
  }
}

/** Build a synthetic line from a single block. */
function line(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  angle?: number,
): TextLine<ApplicationTextBlock> {
  return {
    text: id,
    bounds: { x, y, width, height },
    order: 0,
    blocks: [block(id, x, y, width, height, angle)],
  }
}

const box = (x: number, y: number, width: number, height: number): TextBounds => ({
  x,
  y,
  width,
  height,
})

describe('neutral text-layout consumer', () => {
  it('preserves the concrete block type in a line and a paragraph', () => {
    const textLine: TextLine<ApplicationTextBlock> = {
      text: 'line',
      bounds: box(10, 20, 100, 16),
      order: 0,
      blocks: [
        { id: 'b1', text: 'line', bounds: box(10, 20, 100, 16), applicationEvidence: 'kept' },
      ],
    }
    const paragraph: TextParagraph<TextLine<ApplicationTextBlock>> = {
      text: 'line',
      bounds: box(10, 20, 100, 16),
      order: 0,
      lines: [textLine],
    }

    // Compile-time proof: the block keeps the extended type, so its
    // application field is reachable without a cast or an untyped payload.
    const evidence: string | undefined = textLine.blocks[0]?.applicationEvidence
    const paragraphEvidence: string | undefined = paragraph.lines[0]?.blocks[0]?.applicationEvidence
    expect(evidence).toBe('kept')
    expect(paragraphEvidence).toBe('kept')
  })

  it('measures a tilted block by its oriented thickness', () => {
    const tilted = {
      bounds: box(0, 0, 200, 60),
      rotation: { angle: -0.2, length: 200, thickness: 14 },
    }

    expect(layoutBounds(tilted)).toEqual({ x: 0, y: 23, width: 200, height: 14 })
    // A block without rotation keeps its own box unchanged.
    expect(layoutBounds({ bounds: box(0, 0, 200, 60) })).toEqual(box(0, 0, 200, 60))
  })

  it('computes gaps, overlaps and the union of boxes', () => {
    const a = box(0, 0, 10, 10)
    const b = box(20, 0, 10, 10)
    const overlapping = box(5, 0, 10, 10)

    expect(horizontalGap(a, b)).toBe(10)
    expect(horizontalGap(a, overlapping)).toBe(0)
    expect(verticalGap(a, box(0, 25, 10, 10))).toBe(15)
    expect(verticalOverlapRatio(a, box(0, 5, 10, 10))).toBeCloseTo(0.5)

    expect(unionBounds([])).toEqual(box(0, 0, 0, 0))
    expect(unionBounds([a, b])).toEqual(box(0, 0, 30, 10))
  })

  it('projects a tilted center for positive, negative and zero slopes', () => {
    const oriented = (y: number, angle: number) => ({
      bounds: box(0, y, 200, 20),
      rotation: { angle, length: 200, thickness: 20 },
    })

    expect(projectedCenterY({ bounds: box(0, 0, 200, 20) }, 100)).toBe(10)

    const up = oriented(100, -0.5)
    const down = oriented(100, 0.5)
    // At the reference the up-tilted center rises and the down-tilted one falls
    // by the same magnitude.
    expect(projectedCenterY(up, 200)).toBeLessThan(110)
    expect(projectedCenterY(down, 200)).toBeGreaterThan(110)
    expect(projectedCenterY(up, 200) - 110).toBeCloseTo(-(projectedCenterY(down, 200) - 110))
  })

  it('estimates the column left with the lower median of the long lines', () => {
    // Only boxes wider than 35% of the image participate; the lower median of
    // the two long lefts stays on the margin even when the wider one is
    // indented.
    const lefts = [box(20, 0, 400, 16), box(60, 30, 400, 16), box(0, 60, 50, 16)]
    expect(estimateColumnLeft(lefts, 1000)).toBe(20)
    expect(estimateColumnLeft([box(0, 0, 50, 16)], 1000)).toBeNull()
  })

  it('orders lines top to bottom and left to right within a row', () => {
    const ordered = orderLines([
      line('bottom', 20, 100, 100, 16),
      line('right', 200, 20, 100, 16),
      line('left', 20, 20, 100, 16),
    ])

    expect(ordered.map((entry) => entry.text)).toEqual(['left', 'right', 'bottom'])
    expect(ordered.map((entry) => entry.order)).toEqual([0, 1, 2])
  })

  it('falls back to row-major ordering when no tilted flow is supported', () => {
    const level = [line('a', 20, 20, 400, 16), line('b', 20, 50, 400, 16)]
    expect(detectTiltedFlow(level, 1000).reference).toBeNull()
    expect(detectTiltedFlow(level, 1000).trace.reason).toBe('insufficient rotated lines')

    const tilted = [line('a', 20, 20, 400, 16, -0.1), line('b', 20, 50, 400, 16, -0.1)]
    expect(detectTiltedFlow(tilted, undefined).reference).toBeNull()
    expect(detectTiltedFlow(tilted, undefined).trace.reason).toBe('image width unavailable')
  })

  it('recognises a tilted single column for both slopes and rejects a competing column', () => {
    for (const angle of [-0.1, 0.1]) {
      const column = [line('a', 20, 20, 400, 16, angle), line('b', 20, 50, 400, 16, angle)]
      const decision = detectTiltedFlow(column, 1000)
      expect(decision.reference).toEqual({ xRef: 20, tolerance: 80 })
      expect(decision.trace.source).toBe('tilted-flow')
    }

    const twoColumns = [
      line('a', 20, 20, 400, 16, -0.1),
      line('b', 20, 50, 400, 16, -0.1),
      line('c', 620, 20, 400, 16, -0.1),
      line('d', 620, 50, 400, 16, -0.1),
    ]
    const decision = detectTiltedFlow(twoColumns, 1000)
    expect(decision.reference).toBeNull()
    expect(decision.trace.reason).toBe('competing column')
  })

  it('orders a flow by the projected center and reassigns consecutive orders', () => {
    const flow = { xRef: 20, tolerance: 80 }
    const ordered = orderByFlow(
      [line('lower', 20, 50, 400, 16, -0.1), line('upper', 20, 20, 400, 16, -0.1)],
      flow,
      16,
    )

    expect(ordered.map((entry) => entry.text)).toEqual(['upper', 'lower'])
    expect(ordered.map((entry) => entry.order)).toEqual([0, 1])
  })
})
