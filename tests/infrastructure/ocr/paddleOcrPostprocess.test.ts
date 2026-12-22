import { describe, expect, it } from 'vitest'

import {
  argmaxWithConfidence,
  assertRecognizerDictionaryMatchesModel,
  buildPaddleOcrTextLines,
  decodeCTCGreedy,
  decodeCTCGreedyWithAlignment,
  expectedRecognizerClassCount,
  extractTextBoxesFromProbabilityMap,
  filterPaddleOcrTextLines,
  scalePaddleOcrBoxes,
  sortBoxesForReadingOrder,
  type PaddleOcrBox,
  type PaddleOcrTextLine,
} from '@confidentscan/ocr-core'

/** Build a probability map of `width x height` with the given values. */
const buildMap = (
  width: number,
  height: number,
  values: ReadonlyArray<readonly [number, number, number]>,
): Float32Array => {
  const map = new Float32Array(width * height)
  for (const [x, y, value] of values) {
    map[y * width + x] = value
  }
  return map
}

/** Fill an inclusive rectangle of a probability map with a value. */
const fillRect = (
  map: Float32Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value: number,
): void => {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      map[y * width + x] = value
    }
  }
}

describe('extractTextBoxesFromProbabilityMap', () => {
  it('turns a single high-probability rectangle into one box, expanded by unclip', () => {
    const width = 10
    const height = 10
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 4, 3, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)

    // A 3x3 region has area 9 and perimeter 12, so the DB unclip offset is
    // 9 * 1.5 / 12 = 1.125 and the box grows by 1.125 on every side (clamped to
    // the top edge of the map).
    expect(boxes).toHaveLength(1)
    expect(boxes[0]?.score).toBeCloseTo(1)
    expect(boxes[0]?.x).toBeCloseTo(2 - 1.125)
    expect(boxes[0]?.y).toBeCloseTo(0)
    expect(boxes[0]?.width).toBeCloseTo(3 + 2 * 1.125)
    // The top side is clamped to the map edge, so only the bottom grows.
    expect(boxes[0]?.height).toBeCloseTo(3 + 1.125 + 1)
  })

  it('does not expand a region when the unclip ratio is zero', () => {
    const width = 10
    const height = 10
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 4, 3, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toEqual([{ x: 2, y: 1, width: 3, height: 3, score: 1 }])
  })

  it('returns components ordered by descending score', () => {
    const width = 12
    const height = 12
    const map = buildMap(width, height, [])
    fillRect(map, width, 0, 0, 2, 2, 0.9)
    fillRect(map, width, 6, 6, 8, 8, 0.7)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)

    expect(boxes).toHaveLength(2)
    expect(boxes[0]?.score).toBeCloseTo(0.9)
    expect(boxes[1]?.score).toBeCloseTo(0.7)
  })

  it('drops a region whose mean score is below the box threshold', () => {
    const width = 12
    const height = 12
    const map = buildMap(width, height, [])
    // Every pixel is above the 0.3 pixel threshold, but the region mean (0.4)
    // is below the 0.6 box threshold.
    fillRect(map, width, 1, 1, 5, 5, 0.4)

    expect(extractTextBoxesFromProbabilityMap(map, width, height)).toEqual([])
    expect(
      extractTextBoxesFromProbabilityMap(map, width, height, { boxThreshold: 0.35 }),
    ).toHaveLength(1)
  })

  it('drops pixels below the threshold', () => {
    const width = 8
    const height = 8
    const map = buildMap(width, height, [])
    fillRect(map, width, 1, 1, 3, 3, 0.2)

    expect(extractTextBoxesFromProbabilityMap(map, width, height)).toEqual([])
  })

  it('drops components thinner than the minimum size', () => {
    const width = 8
    const height = 8
    const map = buildMap(width, height, [[1, 1, 1]])

    expect(extractTextBoxesFromProbabilityMap(map, width, height)).toEqual([])
  })

  it('returns an empty list for an all-zero map', () => {
    const map = buildMap(6, 6, [])
    expect(extractTextBoxesFromProbabilityMap(map, 6, 6)).toEqual([])
  })

  it('honours the maxBoxes limit', () => {
    const width = 10
    const height = 10
    const map = buildMap(width, height, [])
    fillRect(map, width, 0, 0, 1, 1, 0.9)
    fillRect(map, width, 4, 0, 5, 1, 0.8)
    fillRect(map, width, 8, 0, 9, 1, 0.7)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { maxBoxes: 2 })

    expect(boxes).toHaveLength(2)
    expect(boxes[0]?.score).toBeCloseTo(0.9)
  })

  it('rejects a map whose length does not match the dimensions', () => {
    expect(() => extractTextBoxesFromProbabilityMap(new Float32Array(5), 3, 3)).toThrow(RangeError)
  })

  it('rejects non-positive dimensions', () => {
    expect(() => extractTextBoxesFromProbabilityMap(new Float32Array(0), 0, 5)).toThrow(RangeError)
  })
})

describe('scalePaddleOcrBoxes', () => {
  it('scales coordinates and preserves the score', () => {
    const boxes: PaddleOcrBox[] = [{ x: 2, y: 1, width: 4, height: 2, score: 0.5 }]

    expect(scalePaddleOcrBoxes(boxes, 3, 4)).toEqual([
      { x: 6, y: 4, width: 12, height: 8, score: 0.5 },
    ])
  })

  it('scales the oriented extents of a rotated box and preserves the angle', () => {
    const boxes: PaddleOcrBox[] = [
      {
        x: 2,
        y: 1,
        width: 10,
        height: 6,
        score: 0.5,
        rotation: { angle: 0.3, length: 8, thickness: 4 },
      },
    ]

    const scaled = scalePaddleOcrBoxes(boxes, 4, 4)

    expect(scaled[0]?.x).toBe(8)
    expect(scaled[0]?.rotation?.angle).toBe(0.3)
    expect(scaled[0]?.rotation?.length).toBeCloseTo(32)
    expect(scaled[0]?.rotation?.thickness).toBeCloseTo(16)
  })

  it('restores the original coordinates of an unclipped box', () => {
    const width = 20
    const height = 10
    const map = buildMap(width, height, [])
    fillRect(map, width, 4, 2, 11, 5, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)
    const scaled = scalePaddleOcrBoxes(boxes, 4, 4)

    expect(scaled).toHaveLength(1)
    // The unclipped box is (4 - d, 2 - d, 8 + 2d, 4 + 2d) with d = 32 * 1.5 / 24.
    const d = (8 * 4 * 1.5) / (2 * (8 + 4))
    expect(scaled[0]?.x).toBeCloseTo((4 - d) * 4)
    expect(scaled[0]?.y).toBeCloseTo((2 - d) * 4)
    expect(scaled[0]?.width).toBeCloseTo((8 + 2 * d) * 4)
    expect(scaled[0]?.height).toBeCloseTo((4 + 2 * d) * 4)
  })
})

describe('DB post-processing of merged and adjacent regions', () => {
  it('splits two lines joined by a thin bridge into separate boxes', () => {
    const width = 12
    const height = 9
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 9, 3, 1)
    fillRect(map, width, 2, 5, 9, 7, 1)
    // A single bridging pixel joins the two lines into one 8-connected region.
    map[4 * width + 5] = 1

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toEqual([
      { x: 2, y: 1, width: 8, height: 3, score: 1 },
      { x: 2, y: 5, width: 8, height: 3, score: 1 },
    ])
  })

  it('does not split a single line whose interior rows are merely thinner', () => {
    const width = 12
    const height = 5
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 9, 3, 1)
    // Drop two of the interior pixels: the row is thinner but still well above
    // the valley fraction, so it is one line, not two.
    map[2 * width + 2] = 0
    map[2 * width + 3] = 0

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(1)
    expect(boxes[0]?.height).toBe(3)
  })

  it('can keep merged lines together when splitting is disabled', () => {
    const width = 12
    const height = 9
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 9, 3, 1)
    fillRect(map, width, 2, 5, 9, 7, 1)
    map[4 * width + 5] = 1

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, {
      unclipRatio: 0,
      splitMergedLines: false,
    })

    expect(boxes).toEqual([{ x: 2, y: 1, width: 8, height: 7, score: 1 }])
  })

  it('still splits two lines of unequal height joined by a single bridge row', () => {
    const width = 12
    const height = 8
    const map = buildMap(width, height, [])
    // Two lines of different heights joined by one bridge row. The component's
    // vertical centroid is fractional, so the across-baseline coordinate must
    // stay continuous; truncating it toward zero would fold the bridge row into
    // the line above and hide the valley.
    fillRect(map, width, 2, 1, 9, 3, 1)
    fillRect(map, width, 2, 5, 9, 6, 1)
    map[4 * width + 5] = 1

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toEqual([
      { x: 2, y: 1, width: 8, height: 3, score: 1 },
      { x: 2, y: 5, width: 8, height: 2, score: 1 },
    ])
  })

  it('keeps regions of different heights separate', () => {
    const width = 16
    const height = 14
    const map = buildMap(width, height, [])
    fillRect(map, width, 1, 1, 6, 3, 0.9)
    fillRect(map, width, 9, 8, 14, 12, 0.8)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(2)
    expect(boxes[0]?.x).toBe(1)
    expect(boxes[0]?.y).toBe(1)
    expect(boxes[0]?.width).toBe(6)
    expect(boxes[0]?.height).toBe(3)
    expect(boxes[0]?.score).toBeCloseTo(0.9)
    expect(boxes[1]?.x).toBe(9)
    expect(boxes[1]?.y).toBe(8)
    expect(boxes[1]?.width).toBe(6)
    expect(boxes[1]?.height).toBe(5)
    expect(boxes[1]?.score).toBeCloseTo(0.8)
  })

  it('keeps two close but unconnected lines as two boxes', () => {
    const width = 12
    const height = 8
    const map = buildMap(width, height, [])
    // A one-row gap keeps the lines 8-connected-disjoint, so no split is needed.
    fillRect(map, width, 2, 1, 9, 3, 0.9)
    fillRect(map, width, 2, 5, 9, 7, 0.9)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(2)
    expect(boxes[0]).toMatchObject({ x: 2, y: 1, width: 8, height: 3 })
    expect(boxes[0]?.score).toBeCloseTo(0.9)
    expect(boxes[1]).toMatchObject({ x: 2, y: 5, width: 8, height: 3 })
    expect(boxes[1]?.score).toBeCloseTo(0.9)
  })

  it('expands a border region but clamps the unclipped box to the map', () => {
    const width = 8
    const height = 8
    const map = buildMap(width, height, [])
    fillRect(map, width, 0, 0, 1, 1, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)

    expect(boxes).toHaveLength(1)
    // The 2x2 corner region would grow past the top-left corner; it is clamped
    // to the map instead of producing negative coordinates.
    expect(boxes[0]?.x).toBe(0)
    expect(boxes[0]?.y).toBe(0)
    // The top-left corner is clamped, so the box grows on the right and bottom
    // only: width = height = 2 + d with d = 4 * 1.5 / 8 = 0.75.
    expect(boxes[0]?.width).toBeCloseTo(2 + (4 * 1.5) / 8)
    expect(boxes[0]?.height).toBeCloseTo(2 + (4 * 1.5) / 8)
  })

  it('keeps two adjacent lines separate after unclip instead of merging them', () => {
    const width = 12
    const height = 9
    const map = buildMap(width, height, [])
    // Two lines one row apart. Expanding each one by the default unclip offset
    // would push them into each other; the stacked overlap is trimmed so the
    // boxes stay separate.
    fillRect(map, width, 2, 1, 9, 3, 0.9)
    fillRect(map, width, 2, 5, 9, 7, 0.9)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)

    expect(boxes).toHaveLength(2)
    const [first, second] = boxes
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    if (first && second) {
      const verticalOverlap =
        Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y)
      expect(verticalOverlap).toBeLessThanOrEqual(0)
    }
  })
})

describe('rotated text boxes', () => {
  /** Fill a slanted line of the given slope and stroke radius into a map. */
  const fillSlantedLine = (
    map: Float32Array,
    width: number,
    slope: number,
    x0: number,
    x1: number,
    offset: number,
    radius: number,
  ): void => {
    for (let x = x0; x <= x1; x += 1) {
      const y = Math.round(slope * x + offset)
      for (let dy = -radius; dy <= radius; dy += 1) {
        map[(y + dy) * width + x] = 1
      }
    }
  }

  it('fits a slanted line with a baseline angle and an oriented extent', () => {
    const width = 60
    const height = 60
    const map = buildMap(width, height, [])
    fillSlantedLine(map, width, 0.5, 5, 45, 2, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(1)
    const rotation = boxes[0]?.rotation
    expect(rotation).toBeDefined()
    // The baseline of `y = 0.5 x` sits at atan(0.5) radians.
    expect(rotation?.angle).toBeCloseTo(Math.atan(0.5), 1)
    // The thickness is the stroke measured across the baseline, a little under
    // the 3-pixel vertical stroke because the line is slanted.
    expect(rotation?.thickness).toBeGreaterThan(2)
    expect(rotation?.thickness).toBeLessThan(3.5)
    // The line is about 40 px long along its own axis.
    expect(rotation?.length).toBeGreaterThan(40)
    // The reported box is the axis-aligned bounding rectangle of the line.
    expect(boxes[0]?.width).toBeGreaterThan(40)
    expect(boxes[0]?.height).toBeGreaterThan(20)
  })

  it('keeps a slanted line as one box instead of cutting it at horizontal valleys', () => {
    const width = 80
    const height = 80
    const map = buildMap(width, height, [])
    // A steep line: each horizontal row holds only a couple of pixels, which a
    // horizontal valley splitter would mistake for line separators.
    fillSlantedLine(map, width, 2, 6, 30, 0, 2)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(1)
    expect(boxes[0]?.rotation?.angle).toBeCloseTo(Math.atan(2), 1)
  })

  it('splits two parallel slanted lines joined by a bridge into rotated boxes', () => {
    const width = 60
    const height = 60
    const map = buildMap(width, height, [])
    fillSlantedLine(map, width, 0.5, 5, 45, 2, 1)
    fillSlantedLine(map, width, 0.5, 5, 45, 14, 1)
    // A vertical bridge joins the two lines into one 8-connected component.
    const bridgeTop = Math.round(0.5 * 25 + 2) + 2
    for (let y = bridgeTop; y <= bridgeTop + 9; y += 1) {
      map[y * width + 25] = 1
    }

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(2)
    for (const box of boxes) {
      expect(box.rotation?.angle).toBeCloseTo(Math.atan(0.5), 1)
    }
  })

  it('does not attach a rotation to an axis-aligned line', () => {
    const width = 12
    const height = 6
    const map = buildMap(width, height, [])
    fillRect(map, width, 2, 1, 9, 3, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toEqual([{ x: 2, y: 1, width: 8, height: 3, score: 1 }])
  })

  it('does not attach a rotation to a non-line blob with a diagonal principal axis', () => {
    const width = 6
    const height = 6
    const map = buildMap(width, height, [])
    // An L-shaped component has a diagonal principal axis but is not a line, so
    // its angle is ignored and it keeps its axis-aligned box.
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [0, 2],
    ] as const) {
      map[y * width + x] = 1
    }

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(1)
    expect(boxes[0]?.rotation).toBeUndefined()
  })

  it('expands a rotated box along its baseline on unclip and keeps the angle', () => {
    const width = 60
    const height = 60
    const map = buildMap(width, height, [])
    fillSlantedLine(map, width, 0.5, 5, 45, 2, 1)

    const withoutUnclip = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })
    const withUnclip = extractTextBoxesFromProbabilityMap(map, width, height)

    expect(withoutUnclip).toHaveLength(1)
    expect(withUnclip).toHaveLength(1)
    expect(withUnclip[0]?.rotation?.angle).toBeCloseTo(withoutUnclip[0]?.rotation?.angle ?? 0, 10)
    expect(withUnclip[0]?.rotation?.length ?? 0).toBeGreaterThan(
      withoutUnclip[0]?.rotation?.length ?? 0,
    )
    expect(withUnclip[0]?.rotation?.thickness ?? 0).toBeGreaterThan(
      withoutUnclip[0]?.rotation?.thickness ?? 0,
    )
  })
})

describe('sortBoxesForReadingOrder', () => {
  it('orders boxes top to bottom and left to right within a row', () => {
    const boxes: PaddleOcrBox[] = [
      { x: 100, y: 0, width: 20, height: 10, score: 1 },
      { x: 0, y: 1, width: 20, height: 10, score: 1 },
      { x: 0, y: 50, width: 20, height: 10, score: 1 },
    ]

    const ordered = sortBoxesForReadingOrder(boxes)

    expect(ordered.map((box) => [box.x, box.y])).toEqual([
      [0, 1],
      [100, 0],
      [0, 50],
    ])
  })

  it('groups chained centers within the tolerance into a single row', () => {
    const boxes: PaddleOcrBox[] = [
      { x: 30, y: 18, width: 10, height: 2, score: 1 },
      { x: 0, y: 0, width: 10, height: 2, score: 1 },
      { x: 10, y: 9, width: 10, height: 2, score: 1 },
    ]

    expect(sortBoxesForReadingOrder(boxes, 10).map((box) => box.x)).toEqual([0, 10, 30])
  })

  it('produces the same order regardless of the input order', () => {
    const a: PaddleOcrBox = { x: 0, y: 0, width: 10, height: 10, score: 1 }
    const b: PaddleOcrBox = { x: 100, y: 3, width: 10, height: 10, score: 1 }
    const c: PaddleOcrBox = { x: 0, y: 40, width: 10, height: 10, score: 1 }

    const expected = [a, b, c]
    expect(sortBoxesForReadingOrder([c, a, b])).toEqual(expected)
    expect(sortBoxesForReadingOrder([b, c, a])).toEqual(expected)
  })
})

describe('decodeCTCGreedy', () => {
  const dictionary = ['а', 'б', 'в']

  it('collapses repeats and drops the blank class', () => {
    const result = decodeCTCGreedy([1, 1, 0, 2, 2, 3], dictionary)
    expect(result.text).toBe('абв')
  })

  it('computes the mean confidence of the emitted characters', () => {
    const result = decodeCTCGreedy([1, 0, 2], dictionary, [0.8, 0.9, 0.6])
    expect(result.text).toBe('аб')
    expect(result.confidence).toBeCloseTo(0.7)
  })

  it('returns an empty text for an all-blank output', () => {
    expect(decodeCTCGreedy([0, 0, 0], dictionary)).toEqual({ text: '' })
  })

  it('skips classes outside the dictionary', () => {
    expect(decodeCTCGreedy([9], dictionary).text).toBe('')
  })

  it('decodes a single-character output', () => {
    expect(decodeCTCGreedy([2], dictionary).text).toBe('б')
  })

  it('keeps repeated characters that are separated by a blank', () => {
    // CTC collapses only adjacent equal classes, so `б б` must survive.
    expect(decodeCTCGreedy([2, 0, 2], dictionary).text).toBe('бб')
  })

  it('maps the trailing space class to a space when the dictionary has it', () => {
    const withSpace = ['а', 'б', 'в', ' ']
    // Class 4 is one past the three characters and lands on the space.
    expect(decodeCTCGreedy([1, 4, 2], withSpace).text).toBe('а б')
  })
})

describe('decodeCTCGreedyWithAlignment', () => {
  const dictionary = ['а', 'б', 'в']

  it('keeps the plain decoder text and confidence bit-for-bit', () => {
    const indices = [0, 1, 1, 0, 2, 3, 3, 0, 1]
    const probabilities = [0.1, 0.8, 0.7, 0.2, 0.6, 0.9, 0.9, 0.3, 0.4]

    const plain = decodeCTCGreedy(indices, dictionary, probabilities)
    const aligned = decodeCTCGreedyWithAlignment(indices, dictionary, probabilities)

    expect(aligned.text).toBe(plain.text)
    expect(aligned.confidence).toBe(plain.confidence)
  })

  it('reports two non-overlapping positions for a repeated class split by a blank', () => {
    const aligned = decodeCTCGreedyWithAlignment([0, 1, 1, 0, 1], dictionary)

    expect(aligned.text).toBe('аа')
    expect(aligned.alignment).toHaveLength(2)
    expect(aligned.alignment[0]).toMatchObject({
      offset: 0,
      length: 1,
      classIndex: 1,
      startStep: 1,
      endStepExclusive: 3,
    })
    expect(aligned.alignment[1]).toMatchObject({
      offset: 1,
      length: 1,
      classIndex: 1,
      startStep: 4,
      endStepExclusive: 5,
    })
  })

  it('spans the whole run of a repeated class in endStepExclusive', () => {
    const aligned = decodeCTCGreedyWithAlignment([1, 1, 1, 0], dictionary)

    expect(aligned.alignment).toHaveLength(1)
    expect(aligned.alignment[0]).toMatchObject({ startStep: 0, endStepExclusive: 3 })
  })

  it('records the emission-step confidence and the maximum over the run', () => {
    const aligned = decodeCTCGreedyWithAlignment(
      [1, 1, 1, 0, 2],
      dictionary,
      [0.6, 0.7, 0.9, 0.2, 0.5],
    )

    expect(aligned.alignment[0]).toMatchObject({ confidence: 0.6, maxConfidence: 0.9 })
    expect(aligned.alignment[1]).toMatchObject({ confidence: 0.5, maxConfidence: 0.5 })
  })

  it('skips a class whose dictionary entry is missing without emitting a glyph', () => {
    const aligned = decodeCTCGreedyWithAlignment([1, 5, 2], dictionary)

    expect(aligned.text).toBe('аб')
    expect(aligned.alignment.map((entry) => entry.classIndex)).toEqual([1, 2])
  })

  it('keeps offsets in UTF-16 units for a surrogate-pair token', () => {
    const withSurrogate = ['а', '𐐷']
    const aligned = decodeCTCGreedyWithAlignment([2, 1], withSurrogate)

    expect(aligned.text).toBe('𐐷а')
    expect(aligned.alignment[0]).toMatchObject({ offset: 0, length: 2 })
    expect(aligned.alignment[1]).toMatchObject({ offset: 2, length: 1 })
  })

  it('returns an empty alignment for an all-blank output', () => {
    expect(decodeCTCGreedyWithAlignment([0, 0], dictionary)).toEqual({ text: '', alignment: [] })
  })

  it('omits per-glyph confidences when no probabilities are supplied', () => {
    const aligned = decodeCTCGreedyWithAlignment([1], dictionary)

    expect(aligned.alignment[0]?.confidence).toBeUndefined()
    expect(aligned.alignment[0]?.maxConfidence).toBeUndefined()
  })
})

describe('recognizer class count validation', () => {
  it('expects one class per character plus the CTC blank', () => {
    expect(expectedRecognizerClassCount(163)).toBe(164)
    expect(expectedRecognizerClassCount(164)).toBe(165)
  })

  it('rejects a blank layout where the blank overlaps the character range', () => {
    // blankIndex 1 and characterOffset 1 would make class 1 both the blank and
    // the first character, which the decoder cannot represent.
    expect(() => expectedRecognizerClassCount(163, { blankIndex: 1, characterOffset: 1 })).toThrow(
      RangeError,
    )
  })

  it('accepts a model whose class count matches the dictionary', () => {
    expect(() => assertRecognizerDictionaryMatchesModel(164, 163)).not.toThrow()
  })

  it('rejects a model with one class fewer than the dictionary needs', () => {
    expect(() => assertRecognizerDictionaryMatchesModel(163, 163)).toThrow(RangeError)
  })

  it('rejects a model with one class more than the dictionary needs', () => {
    expect(() => assertRecognizerDictionaryMatchesModel(165, 163)).toThrow(RangeError)
  })
})

describe('argmaxWithConfidence', () => {
  it('returns the winning class and its softmax probability per step', () => {
    const logits = new Float32Array([0, 0, 0, 10, 0, 0])

    const { indices, probabilities } = argmaxWithConfidence(logits, 2, 3)

    expect(indices).toEqual([0, 0])
    expect(probabilities[0]).toBeCloseTo(1 / 3)
    expect(probabilities[1]).toBeGreaterThan(0.99)
  })

  it('keeps the raw score when softmax is disabled', () => {
    const logits = new Float32Array([0.1, 0.7, 0.2])

    const { indices, probabilities } = argmaxWithConfidence(logits, 1, 3, false)

    expect(indices).toEqual([1])
    expect(probabilities[0]).toBeCloseTo(0.7)
  })

  it('rejects a logits length that does not match the dimensions', () => {
    expect(() => argmaxWithConfidence(new Float32Array(3), 2, 3)).toThrow(RangeError)
  })

  it('never leaks a non-finite probability when softmax sees an all -Infinity row', () => {
    const logits = new Float32Array([-Infinity, -Infinity, -Infinity])

    const { probabilities } = argmaxWithConfidence(logits, 1, 3)

    expect(Number.isFinite(probabilities[0])).toBe(true)
    expect(probabilities[0]).toBe(0)
  })
})

describe('buildPaddleOcrTextLines', () => {
  const box: PaddleOcrBox = { x: 0, y: 0, width: 10, height: 5, score: 0.9 }

  it('pairs boxes with their recognitions and drops blank text', () => {
    const lines = buildPaddleOcrTextLines(
      [box, box],
      [{ text: 'привет', confidence: 0.9 }, { text: '   ' }],
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual({ box, text: 'привет', confidence: 0.9 })
  })

  it('omits the confidence when the recognition has none', () => {
    const lines = buildPaddleOcrTextLines([box], [{ text: 'текст' }])
    expect(lines[0]).toEqual({ box, text: 'текст' })
  })

  it('carries the opaque additional-recognition payload through to the line', () => {
    const additionalRecognition = { prefixRetrySkippedReason: 'the block is rotated' }

    const lines = buildPaddleOcrTextLines([box], [{ text: '48 2', additionalRecognition }])

    expect(lines[0]?.additionalRecognition).toBe(additionalRecognition)
  })

  it('rejects mismatched list lengths', () => {
    expect(() => buildPaddleOcrTextLines([box], [])).toThrow(RangeError)
  })
})

describe('filterPaddleOcrTextLines', () => {
  const line = (overrides: Partial<PaddleOcrTextLine> = {}): PaddleOcrTextLine => ({
    box: { x: 0, y: 0, width: 20, height: 20, score: 0.9 },
    text: 'текст',
    confidence: 0.9,
    ...overrides,
  })

  it('keeps lines that pass both thresholds', () => {
    const kept = filterPaddleOcrTextLines([
      line(),
      line({ confidence: 0.5, box: { x: 0, y: 0, width: 20, height: 10, score: 0.9 } }),
    ])

    expect(kept).toHaveLength(2)
  })

  it('drops lines below the confidence threshold', () => {
    const kept = filterPaddleOcrTextLines([line({ confidence: 0.49 })])

    expect(kept).toEqual([])
  })

  it('drops lines shorter than the height threshold', () => {
    const kept = filterPaddleOcrTextLines([
      line({ box: { x: 0, y: 0, width: 20, height: 9, score: 0.9 } }),
    ])

    expect(kept).toEqual([])
  })

  it('keeps lines without a reported confidence', () => {
    const kept = filterPaddleOcrTextLines([line({ confidence: undefined })])

    expect(kept).toHaveLength(1)
  })

  it('preserves the order of the surviving lines', () => {
    const first = line({ text: 'первый' })
    const second = line({ text: 'второй' })
    const kept = filterPaddleOcrTextLines([first, line({ confidence: 0.1 }), second])

    expect(kept.map((entry) => entry.text)).toEqual(['первый', 'второй'])
  })

  it('accepts custom thresholds', () => {
    const kept = filterPaddleOcrTextLines(
      [line({ confidence: 0.2, box: { x: 0, y: 0, width: 20, height: 3, score: 0.9 } })],
      { minConfidence: 0.1, minHeightPx: 2 },
    )

    expect(kept).toHaveLength(1)
  })

  it('returns an empty list for empty input', () => {
    expect(filterPaddleOcrTextLines([])).toEqual([])
  })
})
