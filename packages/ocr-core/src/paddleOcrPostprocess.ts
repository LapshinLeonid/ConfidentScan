/**
 * Pure post-processing for the PaddleOCR ONNX prototype.
 *
 * PaddleOCR splits recognition into two models. The detector emits a per-pixel
 * text probability map (the "differentiable binarization" output), and the
 * recognizer emits a per-timestep class distribution decoded with a CTC greedy
 * decoder. Both steps are pure array transformations, so they live here,
 * separated from the ONNX Runtime session and the canvas raster, and can be
 * tested with synthetic inputs.
 *
 * The module never performs any I/O: it turns arrays into boxes and text and
 * lets {@link PaddleOcrEngine} decide how to feed and consume them.
 */

/** Axis-aligned text box in the coordinate system of the probability map. */
export interface PaddleOcrBox {
  /** Horizontal offset of the box, in map pixels. */
  readonly x: number

  /** Vertical offset of the box, in map pixels. */
  readonly y: number

  /** Width of the box, in map pixels. */
  readonly width: number

  /** Height of the box, in map pixels. */
  readonly height: number

  /** Mean text probability inside the box, in the range from 0 to 1. */
  readonly score: number

  /**
   * Oriented geometry of the region, absent for an axis-aligned box.
   *
   * The `x`/`y`/`width`/`height` fields above always describe the axis-aligned
   * bounding rectangle of the region. A slanted line additionally carries the
   * direction of its baseline and its extents along and across that baseline,
   * so the recognizer can be fed an upright crop instead of the skewed bounding
   * rectangle.
   */
  readonly rotation?: PaddleOcrBoxRotation
}

/**
 * Oriented geometry of a detected text region.
 *
 * The direction of the baseline is obtained by a least-squares fit (total
 * least squares on the weighted pixel cloud), which is the principal axis of
 * the region. The extents are measured along that axis (`length`) and across
 * it (`thickness`), both in the same pixel units as the bounding rectangle.
 */
export interface PaddleOcrBoxRotation {
  /**
   * Rotation of the text baseline in radians.
   *
   * The angle is measured in the probability-map coordinate system (the
   * vertical axis grows downward) and is normalized so the cosine is
   * non-negative, i.e. the baseline points to the right. A horizontal line has
   * an angle of zero; a positive angle tilts the baseline downward to the
   * right.
   */
  readonly angle: number

  /** Length of the region along its baseline, in map pixels. */
  readonly length: number

  /** Thickness of the region across its baseline, in map pixels. */
  readonly thickness: number
}

/** Options that tune {@link extractTextBoxesFromProbabilityMap}. */
export interface ExtractTextBoxesOptions {
  /**
   * Probability above which a pixel is considered text.
   *
   * Defaults to `0.3`, the threshold PaddleOCR uses for the DB detector.
   */
  readonly threshold?: number

  /**
   * Mean text probability a region must reach to be kept as a box.
   *
   * The per-pixel threshold decides which pixels are text; this second, box
   * level threshold drops whole regions whose mean score is too low, the way
   * PaddleOCR's DB post-processing filters by `box_thresh`. Defaults to `0.6`.
   */
  readonly boxThreshold?: number

  /**
   * How far a region is expanded before it becomes a box.
   *
   * PaddleOCR "unclips" each detected region by pushing its border outward so
   * the shrunk text core is turned back into a box around the full glyphs. The
   * offset is `area * unclipRatio / perimeter`, so the ratio is the fraction of
   * the region's area added back as a border. Defaults to `1.5`, the PaddleOCR
   * value.
   */
  readonly unclipRatio?: number

  /**
   * Minimum width and height of a box, in map pixels.
   *
   * Components thinner than this are treated as noise and dropped. Defaults to
   * `2`.
   */
  readonly minSize?: number

  /**
   * Whether to split regions that merged several lines into one component.
   *
   * Adjacent lines can be joined by a thin bridge in the probability map, so
   * one connected component spans two lines. When enabled, such a component is
   * cut along the low-density row valley between the lines, restoring separate
   * boxes. Defaults to `true`.
   */
  readonly splitMergedLines?: boolean

  /**
   * Upper bound on the number of boxes returned.
   *
   * When a map produces more components, the highest-scoring ones are kept, so
   * a noisy map cannot make the prototype allocate an unbounded number of
   * crops. Defaults to `1000`.
   */
  readonly maxBoxes?: number
}

/** Default values of {@link ExtractTextBoxesOptions}. */
export const DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS = {
  threshold: 0.3,
  boxThreshold: 0.6,
  unclipRatio: 1.5,
  minSize: 2,
  splitMergedLines: true,
  maxBoxes: 1000,
} as const satisfies Required<ExtractTextBoxesOptions>

/**
 * Fraction of the strongest row below which a row counts as a line separator.
 *
 * When a component spans several lines joined by a bridge, the bridging rows
 * carry far fewer text pixels than a real line row. A row whose pixel count is
 * below this fraction of the component's densest row, and which has text rows
 * both above and below it, is treated as a valley and the component is split
 * there.
 */
const SPLIT_VALLEY_FRACTION = 0.2

/**
 * Baseline angle below which a component is treated as axis-aligned.
 *
 * A perfectly horizontal line has a principal axis of exactly zero, but
 * floating-point noise leaves a small residual. Angles below this bound are
 * snapped to zero, so an ordinary horizontal line keeps its exact
 * axis-aligned box and never reports a spurious rotation.
 */
const MIN_ROTATION_ANGLE = Math.PI / 360

/**
 * Minimum length-to-thickness ratio for a component to count as a slanted line.
 *
 * A compact blob (a single glyph, or an L-shaped component) can have a diagonal
 * principal axis without being a line, so its angle is ignored unless the
 * component is clearly elongated. Only then is the baseline direction reliable
 * and worth rotating the crop for.
 */
const MIN_ROTATION_ASPECT_RATIO = 2.5

/** A recognized line: its box and the text decoded from the cropped region. */
export interface PaddleOcrTextLine {
  /** Bounding box of the line, in the coordinate system of the source image. */
  readonly box: PaddleOcrBox

  /** Recognized text of the line. */
  readonly text: string

  /**
   * Recognition confidence in the range from 0 to 100, or absent when the
   * recognizer did not report a probability.
   */
  readonly confidence?: number

  /**
   * Application-defined enrichment attached by an additional-recognition
   * strategy, or absent.
   *
   * The engine treats the payload as opaque and only carries it next to the
   * untouched first-pass result; the application interprets it. The payload is
   * serializable, so the document can cross a `postMessage` boundary.
   */
  readonly additionalRecognition?: unknown
}

/** Result of decoding one recognizer output with the CTC greedy decoder. */
export interface CTCDecodeResult {
  /** Decoded text. */
  readonly text: string

  /**
   * Mean probability of the decoded characters in the range from 0 to 1, or
   * absent when no per-step probabilities were supplied.
   */
  readonly confidence?: number
}

/**
 * Alignment of one emitted glyph inside a CTC decode.
 *
 * The greedy decoder collapses a run of equal classes into one glyph, so a
 * glyph has no single time step. The record keeps the character range the glyph
 * covers in the decoded text (in UTF-16 units) together with the run of time
 * steps it was collapsed from, so a consumer can map a character back to an
 * approximate horizontal position without re-running the model.
 */
export interface CTCTokenAlignment {
  /** UTF-16 offset of the glyph inside the decoded text. */
  readonly offset: number

  /** UTF-16 length of the glyph inside the decoded text. */
  readonly length: number

  /** Class index the glyph was decoded from. */
  readonly classIndex: number

  /** First time step of the glyph's consecutive class run. */
  readonly startStep: number

  /** Exclusive end time step of the glyph's consecutive class run. */
  readonly endStepExclusive: number

  /**
   * Probability of the emission step (the first step of the run) in the range
   * from 0 to 1, or absent when no per-step probabilities were supplied.
   */
  readonly confidence?: number

  /**
   * Maximum probability over the glyph's run, or absent when no per-step
   * probabilities were supplied.
   */
  readonly maxConfidence?: number
}

/** Result of decoding one recognizer output together with its CTC alignment. */
export interface CTCDecodeWithAlignmentResult {
  /** Decoded text; identical to {@link decodeCTCGreedy}. */
  readonly text: string

  /** Mean probability of the emitted glyphs, when probabilities were supplied. */
  readonly confidence?: number

  /** One record per emitted glyph, in reading order. */
  readonly alignment: readonly CTCTokenAlignment[]
}

/** Options that tune {@link decodeCTCGreedy}. */
export interface CTCDecodeOptions {
  /**
   * Class index that represents the CTC blank symbol.
   *
   * Defaults to `0`, as in the PaddleOCR recognition models.
   */
  readonly blankIndex?: number

  /**
   * Offset between a class index and its position in the dictionary.
   *
   * With the default `1`, class `1` maps to `dictionary[0]`, class `2` to
   * `dictionary[1]` and so on, matching the PaddleOCR models where class `0`
   * is the blank symbol.
   */
  readonly characterOffset?: number
}

/** Default values of {@link CTCDecodeOptions}. */
export const DEFAULT_CTC_DECODE_OPTIONS = {
  blankIndex: 0,
  characterOffset: 1,
} as const satisfies Required<CTCDecodeOptions>

/**
 * Number of classes a recognizer must emit for a given character dictionary.
 *
 * The recognizer emits one class per dictionary character plus the CTC blank,
 * so with the default offset of `1` a dictionary of `n` characters must be
 * decoded from `n + 1` classes. Comparing the model's class count with this
 * value is how a model/dictionary mismatch is detected before decoding.
 *
 * The blank must be the single special token immediately below the character
 * range (`blankIndex === characterOffset - 1`), which is the layout
 * {@link decodeCTCGreedy} assumes. Any other combination would make a class
 * both the blank and a character, so it is rejected instead of returning a
 * plausible-but-wrong count.
 *
 * Args:
 *   dictionaryLength: Number of characters in the dictionary.
 *   options: Optional blank index and dictionary offset.
 *
 * Returns:
 *   The expected number of classes.
 *
 * Raises:
 *   RangeError: When the blank index is not exactly one below the character
 *     offset.
 */
export function expectedRecognizerClassCount(
  dictionaryLength: number,
  options: CTCDecodeOptions = {},
): number {
  const blankIndex = options.blankIndex ?? DEFAULT_CTC_DECODE_OPTIONS.blankIndex
  const characterOffset = options.characterOffset ?? DEFAULT_CTC_DECODE_OPTIONS.characterOffset
  if (blankIndex !== characterOffset - 1) {
    throw new RangeError(
      `The CTC blank must be the single token immediately below the character range, ` +
        `so blankIndex (${blankIndex}) must equal characterOffset - 1 (${characterOffset - 1}).`,
    )
  }
  return characterOffset + dictionaryLength - blankIndex
}

/**
 * Check that a recognizer's class count matches its character dictionary.
 *
 * A recognizer emits one class per dictionary character plus the CTC blank. If
 * the model has a different number of classes than the dictionary has
 * characters (plus the blank), every class index is shifted and the decoded
 * text is meaningless, so the mismatch is reported as an error instead of
 * silently producing garbage.
 *
 * Args:
 *   classCount: Number of classes the recognizer emits.
 *   dictionaryLength: Number of characters in the dictionary.
 *   options: Optional blank index and dictionary offset.
 *
 * Raises:
 *   RangeError: When `classCount` is not the expected number of classes.
 */
export function assertRecognizerDictionaryMatchesModel(
  classCount: number,
  dictionaryLength: number,
  options: CTCDecodeOptions = {},
): void {
  const expected = expectedRecognizerClassCount(dictionaryLength, options)
  if (classCount !== expected) {
    throw new RangeError(
      `Recognizer emits ${classCount} classes, but the dictionary has ${dictionaryLength} ` +
        `characters and the decoder expects ${expected} classes (one per character plus the ` +
        'CTC blank). The model and the dictionary are incompatible.',
    )
  }
}

/** A slice of one connected component, in component-relative profile rows. */
interface ComponentRowSegment {
  /** First row of the slice, relative to the component's top edge. */
  readonly start: number

  /** Last row of the slice (inclusive), relative to the component's top edge. */
  readonly end: number
}

/**
 * Split one component's slices into line segments at low-density valleys.
 *
 * A component can span several text lines when a thin bridge connects them, so
 * its bounding box is too tall to be one line. The profile is expressed in the
 * component's own (rotated) frame, where a "slice" runs across the baseline, so
 * the split also works for a slanted line. The per-slice pixel counts are
 * inspected for interior valleys — runs of slices carrying far fewer pixels
 * than the component's densest slice — and the component is cut at each such
 * valley. The split is only applied when it yields more than one segment and
 * every segment is at least `minSize` slices tall; otherwise the component is
 * returned whole, so an ordinary ragged line is never cut in two.
 *
 * Args:
 *   rowCount: Text-pixel count of every profile slice.
 *   compHeight: Number of slices in the component profile.
 *   minSize: Minimum height, in slices, a segment must have to be kept.
 *
 * Returns:
 *   One slice per detected line, or a single slice covering the whole
 *   component when no valid split is found.
 */
function splitComponentRows(
  rowCount: Int32Array,
  compHeight: number,
  minSize: number,
): ComponentRowSegment[] {
  const sliceHasText = (start: number, end: number): boolean => {
    for (let row = start; row <= end; row += 1) {
      if ((rowCount[row] ?? 0) > 0) {
        return true
      }
    }
    return false
  }

  let maxCount = 0
  for (let row = 0; row < compHeight; row += 1) {
    if ((rowCount[row] ?? 0) > maxCount) {
      maxCount = rowCount[row] ?? 0
    }
  }

  const whole: ComponentRowSegment = { start: 0, end: compHeight - 1 }
  if (maxCount === 0) {
    return [whole]
  }

  const valley = Math.max(1, maxCount * SPLIT_VALLEY_FRACTION)
  const slices: ComponentRowSegment[] = []
  let sliceStart = 0
  let row = 0
  while (row < compHeight) {
    if ((rowCount[row] ?? 0) < valley) {
      let end = row
      while (end < compHeight && (rowCount[end] ?? 0) < valley) {
        end += 1
      }
      // Only an interior valley separates two lines; a leading or trailing run
      // of low rows belongs to the single line it borders.
      if (row > 0 && end < compHeight) {
        slices.push({ start: sliceStart, end: row - 1 })
        sliceStart = end
      }
      row = end
    } else {
      row += 1
    }
  }
  slices.push({ start: sliceStart, end: compHeight - 1 })

  const segments = slices
    .filter((slice) => slice.end >= slice.start)
    .filter((segment) => sliceHasText(segment.start, segment.end))

  if (
    segments.length <= 1 ||
    segments.some((segment) => segment.end - segment.start + 1 < minSize)
  ) {
    return [whole]
  }

  return segments
}

/**
 * Oriented geometry of a set of text pixels, fitted by least squares.
 *
 * The fields are the same as {@link PaddleOcrBoxRotation} plus the axis-aligned
 * extents and the score inputs, so a single fit can describe a whole component
 * or one of its split segments.
 */
interface OrientedComponentFit {
  /** Horizontal coordinate of the region centre, in map pixels. */
  readonly centerX: number

  /** Vertical coordinate of the region centre, in map pixels. */
  readonly centerY: number

  /** Baseline rotation in radians, snapped to zero when nearly horizontal. */
  readonly angle: number

  /** Extent along the baseline, in map pixels. */
  readonly length: number

  /** Extent across the baseline, in map pixels. */
  readonly thickness: number

  /** Leftmost pixel column of the region, in map pixels. */
  readonly minX: number

  /** Topmost pixel row of the region, in map pixels. */
  readonly minY: number

  /** Rightmost pixel column of the region, in map pixels. */
  readonly maxX: number

  /** Bottommost pixel row of the region, in map pixels. */
  readonly maxY: number

  /** Sum of the text probabilities of the region's pixels. */
  readonly sum: number

  /** Number of text pixels in the region. */
  readonly pixelCount: number
}

/**
 * Fit the oriented geometry of a set of pixels by least squares.
 *
 * The centroid and the covariance of the weighted pixel cloud give the
 * principal axis, which is the text baseline. The extents are then measured
 * along and across that axis, and the axis-aligned extents are the ordinary
 * pixel bounds. A baseline within {@link MIN_ROTATION_ANGLE} of horizontal is
 * snapped to zero so an ordinary line stays axis-aligned.
 *
 * Args:
 *   pixels: Pixel indices (row-major into the map) to fit.
 *   count: Number of valid entries in `pixels`.
 *   width: Width of the probability map in pixels.
 *   map: Text probability per pixel.
 *
 * Returns:
 *   The fitted oriented geometry together with the axis-aligned extents.
 */
function fitOrientedComponent(
  pixels: Int32Array,
  count: number,
  width: number,
  map: ArrayLike<number>,
): OrientedComponentFit {
  let weightSum = 0
  let weightedX = 0
  let weightedY = 0
  let sum = 0
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (let i = 0; i < count; i += 1) {
    const index = pixels[i] ?? 0
    const x = index % width
    const y = (index - x) / width
    const weight = map[index] ?? 0
    weightSum += weight
    weightedX += weight * x
    weightedY += weight * y
    sum += weight
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }

  const centerX = weightSum > 0 ? weightedX / weightSum : (minX + maxX) / 2
  const centerY = weightSum > 0 ? weightedY / weightSum : (minY + maxY) / 2

  let sumXX = 0
  let sumYY = 0
  let sumXY = 0
  for (let i = 0; i < count; i += 1) {
    const index = pixels[i] ?? 0
    const x = index % width
    const y = (index - x) / width
    const weight = map[index] ?? 0
    const dx = x - centerX
    const dy = y - centerY
    sumXX += weight * dx * dx
    sumYY += weight * dy * dy
    sumXY += weight * dx * dy
  }

  let angle = 0.5 * Math.atan2(2 * sumXY, sumXX - sumYY)
  if (Math.abs(angle) < MIN_ROTATION_ANGLE) {
    angle = 0
  }
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)

  let uMin = Number.POSITIVE_INFINITY
  let uMax = Number.NEGATIVE_INFINITY
  let vMin = Number.POSITIVE_INFINITY
  let vMax = Number.NEGATIVE_INFINITY
  for (let i = 0; i < count; i += 1) {
    const index = pixels[i] ?? 0
    const x = index % width
    const y = (index - x) / width
    const u = (x - centerX) * cos + (y - centerY) * sin
    const v = -(x - centerX) * sin + (y - centerY) * cos
    if (u < uMin) uMin = u
    if (u > uMax) uMax = u
    if (v < vMin) vMin = v
    if (v > vMax) vMax = v
  }

  return {
    centerX,
    centerY,
    angle,
    length: uMax - uMin,
    thickness: vMax - vMin,
    minX,
    minY,
    maxX,
    maxY,
    sum,
    pixelCount: count,
  }
}

/**
 * Whether a fitted component is elongated enough to be a slanted line.
 *
 * Only a clearly elongated component has a reliable baseline direction; a
 * compact blob keeps its axis-aligned treatment.
 *
 * Args:
 *   fit: Oriented geometry of the component.
 *
 * Returns:
 *   `true` when the component is slanted and long relative to its thickness.
 */
function isSlantedLine(fit: OrientedComponentFit): boolean {
  return (
    fit.angle !== 0 && fit.thickness > 0 && fit.length >= MIN_ROTATION_ASPECT_RATIO * fit.thickness
  )
}

/**
 * Axis-aligned bounding rectangle of an oriented region.
 *
 * The region is a rectangle centred at `(centerX, centerY)`, rotated by
 * `angle` and `length`/`thickness` pixels along and across its baseline. Its
 * bounding rectangle is the axis-aligned rectangle that just contains it.
 *
 * Args:
 *   centerX: Horizontal coordinate of the region centre, in map pixels.
 *   centerY: Vertical coordinate of the region centre, in map pixels.
 *   angle: Baseline rotation in radians.
 *   length: Extent along the baseline, in map pixels.
 *   thickness: Extent across the baseline, in map pixels.
 *
 * Returns:
 *   The axis-aligned bounding rectangle of the oriented region.
 */
function orientedBounds(
  centerX: number,
  centerY: number,
  angle: number,
  length: number,
  thickness: number,
): { x: number; y: number; width: number; height: number } {
  const cos = Math.abs(Math.cos(angle))
  const sin = Math.abs(Math.sin(angle))
  const halfWidth = (length * cos + thickness * sin) / 2
  const halfHeight = (length * sin + thickness * cos) / 2
  return {
    x: centerX - halfWidth,
    y: centerY - halfHeight,
    width: 2 * halfWidth,
    height: 2 * halfHeight,
  }
}

/**
 * Move an oriented region so its bounding rectangle stays inside the map.
 *
 * The region keeps its angle and extents; only its centre is shifted so the
 * bounding rectangle does not start before the origin or extend past the right
 * or bottom edge. A region larger than the map cannot be fitted, so its
 * bounding rectangle is clamped to the map in the end.
 *
 * Args:
 *   centerX: Horizontal coordinate of the region centre, in map pixels.
 *   centerY: Vertical coordinate of the region centre, in map pixels.
 *   angle: Baseline rotation in radians.
 *   length: Extent along the baseline, in map pixels.
 *   thickness: Extent across the baseline, in map pixels.
 *   mapWidth: Width of the probability map in pixels.
 *   mapHeight: Height of the probability map in pixels.
 *
 * Returns:
 *   The bounding rectangle of the shifted region, clamped to the map.
 */
function clampOrientedBounds(
  centerX: number,
  centerY: number,
  angle: number,
  length: number,
  thickness: number,
  mapWidth: number,
  mapHeight: number,
): { x: number; y: number; width: number; height: number } {
  const cos = Math.abs(Math.cos(angle))
  const sin = Math.abs(Math.sin(angle))
  const halfWidth = (length * cos + thickness * sin) / 2
  const halfHeight = (length * sin + thickness * cos) / 2

  let centerXShifted = centerX
  let centerYShifted = centerY
  if (centerXShifted - halfWidth < 0) {
    centerXShifted = halfWidth
  } else if (centerXShifted + halfWidth > mapWidth) {
    centerXShifted = mapWidth - halfWidth
  }
  if (centerYShifted - halfHeight < 0) {
    centerYShifted = halfHeight
  } else if (centerYShifted + halfHeight > mapHeight) {
    centerYShifted = mapHeight - halfHeight
  }

  const left = Math.max(0, Math.min(mapWidth, centerXShifted - halfWidth))
  const top = Math.max(0, Math.min(mapHeight, centerYShifted - halfHeight))
  const right = Math.max(0, Math.min(mapWidth, centerXShifted + halfWidth))
  const bottom = Math.max(0, Math.min(mapHeight, centerYShifted + halfHeight))
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

/**
 * Expand a detected region outward by the DB `unclip` offset.
 *
 * The offset is `area * ratio / perimeter` (the PaddleOCR `unclip` rule),
 * applied to all four sides of the axis-aligned region, so the shrunk text core
 * grows back into a box around the full glyphs. The expanded box is clamped to
 * the map so it never leaves the probability map; the score is preserved.
 * A rotated region is expanded along its baseline and across it instead, so a
 * slanted line keeps its direction while its oriented box grows the same way.
 *
 * Args:
 *   box: Region to expand, in map pixels.
 *   ratio: Unclip ratio; `0` disables the expansion.
 *   mapWidth: Width of the probability map in pixels.
 *   mapHeight: Height of the probability map in pixels.
 *
 * Returns:
 *   The expanded region, clamped to the map bounds.
 */
function unclipRegion(
  box: PaddleOcrBox,
  ratio: number,
  mapWidth: number,
  mapHeight: number,
): PaddleOcrBox {
  if (ratio <= 0) {
    return box
  }

  const rotation = box.rotation
  if (rotation) {
    const area = rotation.length * rotation.thickness
    const perimeter = 2 * (rotation.length + rotation.thickness)
    const distance = perimeter > 0 ? (area * ratio) / perimeter : 0
    const length = rotation.length + 2 * distance
    const thickness = rotation.thickness + 2 * distance
    const centerX = box.x + box.width / 2
    const centerY = box.y + box.height / 2
    const bounds = clampOrientedBounds(
      centerX,
      centerY,
      rotation.angle,
      length,
      thickness,
      mapWidth,
      mapHeight,
    )
    return { ...bounds, score: box.score, rotation: { angle: rotation.angle, length, thickness } }
  }

  const area = box.width * box.height
  const perimeter = 2 * (box.width + box.height)
  const distance = perimeter > 0 ? (area * ratio) / perimeter : 0

  const left = Math.max(0, box.x - distance)
  const top = Math.max(0, box.y - distance)
  const right = Math.min(mapWidth, box.x + box.width + distance)
  const bottom = Math.min(mapHeight, box.y + box.height + distance)

  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
    score: box.score,
  }
}

/**
 * Separate vertically stacked boxes that the `unclip` expansion made overlap.
 *
 * Expanding every region outward by the same offset can push two neighbouring
 * text lines into each other, so the boxes of adjacent lines end up overlapping
 * and are later read as one block. Only the overlaps between boxes that are
 * stacked one above the other are trimmed — an overlap that is wider than it is
 * tall — because a horizontal overlap between words of the same line is
 * expected and must be preserved. A stacked overlap is cut at its vertical
 * midpoint, so both lines keep an equal share of the shared band and neither
 * grows into the other. Boxes that fall below the minimum size after the cut
 * are dropped, exactly like the boxes filtered before the expansion.
 *
 * Args:
 *   boxes: Expanded boxes, in map pixels.
 *   minSize: Minimum width and height a box must keep to survive the cut.
 *
 * Returns:
 *   A new list of boxes in which stacked overlaps no longer exist; the order and
 *   the scores are preserved.
 */
function separateStackedOverlaps(boxes: readonly PaddleOcrBox[], minSize: number): PaddleOcrBox[] {
  const result = boxes.map((box) => ({ ...box }))

  for (let left = 0; left < result.length; left += 1) {
    for (let right = left + 1; right < result.length; right += 1) {
      const upper = result[left]
      const lower = result[right]
      if (!upper || !lower) {
        continue
      }

      // A rotated region's bounding rectangle is not its true shape, so
      // trimming the shared band would distort the oriented geometry. Rotated
      // regions are left untouched.
      if (upper.rotation || lower.rotation) {
        continue
      }

      const overlapX =
        Math.min(upper.x + upper.width, lower.x + lower.width) - Math.max(upper.x, lower.x)
      const overlapY =
        Math.min(upper.y + upper.height, lower.y + lower.height) - Math.max(upper.y, lower.y)

      // No intersection, or a side-by-side overlap that must be kept: only a
      // stacked overlap (wider than it is tall) is cut.
      if (overlapX <= 0 || overlapY <= 0 || overlapX < overlapY) {
        continue
      }

      const above = upper.y <= lower.y ? upper : lower
      const below = upper.y <= lower.y ? lower : upper
      const midpoint =
        (Math.max(above.y, below.y) + Math.min(above.y + above.height, below.y + below.height)) / 2
      const belowBottom = below.y + below.height

      above.height = Math.max(0, midpoint - above.y)
      below.y = midpoint
      below.height = Math.max(0, belowBottom - midpoint)
    }
  }

  return result.filter((box) => box.width >= minSize && box.height >= minSize)
}

/**
 * Extract axis-aligned text boxes from a DB probability map.
 *
 * The map is post-processed the way PaddleOCR's DB detector is: pixels above
 * `threshold` are grouped into 8-connected components; each component's score
 * is the mean text probability of its pixels and components below
 * `boxThreshold` are dropped; components that merged several lines are split
 * along their low-density row valleys; and every remaining region is expanded
 * with `unclip` so the box covers the full glyphs instead of the shrunk text
 * core. The detector emits a map at a quarter of the input resolution, so the
 * returned coordinates are in map pixels and must be scaled to the source image
 * by the caller (see {@link scalePaddleOcrBoxes}).
 *
 * Args:
 *   map: Text probability per pixel, in row-major order (`width * height`).
 *   width: Width of the probability map in pixels.
 *   height: Height of the probability map in pixels.
 *   options: Optional thresholds, unclip ratio and size filters.
 *
 * Returns:
 *   The detected boxes ordered by descending score, at most `maxBoxes` of them.
 *   An all-zero map yields an empty list.
 *
 * Raises:
 *   RangeError: When `map` does not contain exactly `width * height` values,
 *     when the map dimensions are not positive integers, or when an option is
 *     negative.
 */
export function extractTextBoxesFromProbabilityMap(
  map: ArrayLike<number>,
  width: number,
  height: number,
  options: ExtractTextBoxesOptions = {},
): PaddleOcrBox[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(
      `Probability map dimensions must be positive integers, got ${width}x${height}`,
    )
  }
  if (map.length !== width * height) {
    throw new RangeError(
      `Probability map has ${map.length} values, expected ${width * height} (${width}x${height})`,
    )
  }

  const threshold = options.threshold ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.threshold
  const boxThreshold = options.boxThreshold ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.boxThreshold
  const unclipRatio = options.unclipRatio ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.unclipRatio
  const minSize = options.minSize ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.minSize
  const splitMergedLines =
    options.splitMergedLines ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.splitMergedLines
  const maxBoxes = options.maxBoxes ?? DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS.maxBoxes

  if (threshold < 0 || boxThreshold < 0 || unclipRatio < 0 || minSize < 0 || maxBoxes < 0) {
    throw new RangeError('Text box options must not be negative')
  }

  const isText = new Uint8Array(width * height)
  for (let index = 0; index < map.length; index += 1) {
    if ((map[index] ?? 0) >= threshold) {
      isText[index] = 1
    }
  }

  const visited = new Uint8Array(width * height)
  const candidates: PaddleOcrBox[] = []
  const queue = new Int32Array(width * height)

  for (let start = 0; start < isText.length; start += 1) {
    if (isText[start] !== 1 || visited[start] === 1) {
      continue
    }

    let head = 0
    let tail = 0
    queue[tail] = start
    tail += 1
    visited[start] = 1

    while (head < tail) {
      const index = queue[head] ?? 0
      head += 1

      const x = index % width
      const y = (index - x) / width

      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) {
            continue
          }

          const nx = x + dx
          const ny = y + dy
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
            continue
          }

          const neighbor = ny * width + nx
          if (isText[neighbor] === 1 && visited[neighbor] === 0) {
            visited[neighbor] = 1
            queue[tail] = neighbor
            tail += 1
          }
        }
      }
    }

    // Fit the component's baseline by least squares (total least squares on
    // the weighted pixel cloud the BFS just collected in `queue`). The
    // principal axis is the direction of the text, so the merged-line split
    // runs across the baseline and a slanted line is described by its own
    // rotation instead of an oversized bounding rectangle.
    const wholeFit = fitOrientedComponent(queue, tail, width, map)
    // A compact blob's principal axis is not a text baseline, so the profile
    // stays axis-aligned unless the component is a clear slanted line.
    const profileAngle = isSlantedLine(wholeFit) ? wholeFit.angle : 0
    const cos = Math.cos(profileAngle)
    const sin = Math.sin(profileAngle)

    // Build the component profile in the rotated frame: the slices run across
    // the baseline, so a valley between two lines stays a valley even when the
    // lines are slanted, and a single slanted line is never cut into pieces.
    // The across-baseline coordinate is kept continuous in a `Float64Array`
    // and floored only once: storing it in an integer array would truncate
    // toward zero and fold the two slices straddling a fractional centroid
    // into one, hiding the valley between two lines.
    const perpendicular = new Float64Array(tail)
    let vMin = Number.POSITIVE_INFINITY
    let vMax = Number.NEGATIVE_INFINITY
    for (let i = 0; i < tail; i += 1) {
      const index = queue[i] ?? 0
      const x = index % width
      const y = (index - x) / width
      const v = -(x - wholeFit.centerX) * sin + (y - wholeFit.centerY) * cos
      perpendicular[i] = v
      if (v < vMin) vMin = v
      if (v > vMax) vMax = v
    }
    const binCount = Math.max(1, Math.floor(vMax - vMin) + 1)
    const binCounts = new Int32Array(binCount)
    const pixelBins = new Int32Array(tail)
    for (let i = 0; i < tail; i += 1) {
      const bin = Math.min(binCount - 1, Math.max(0, Math.floor((perpendicular[i] ?? 0) - vMin)))
      pixelBins[i] = bin
      binCounts[bin] = (binCounts[bin] ?? 0) + 1
    }

    const segments: ComponentRowSegment[] = splitMergedLines
      ? splitComponentRows(binCounts, binCount, minSize)
      : [{ start: 0, end: binCount - 1 }]

    // Refit every segment on its own pixels so the reported angle, extents and
    // bounds describe the actual line rather than the merged component.
    const segmentPixels = new Int32Array(tail)
    for (const segment of segments) {
      let segmentPixelCount = 0
      for (let i = 0; i < tail; i += 1) {
        const bin = pixelBins[i] ?? 0
        if (bin >= segment.start && bin <= segment.end) {
          segmentPixels[segmentPixelCount] = queue[i] ?? 0
          segmentPixelCount += 1
        }
      }
      if (segmentPixelCount === 0) {
        continue
      }

      const fit = fitOrientedComponent(segmentPixels, segmentPixelCount, width, map)
      const boxWidth = fit.maxX - fit.minX + 1
      const boxHeight = fit.maxY - fit.minY + 1
      if (boxWidth < minSize || boxHeight < minSize) {
        continue
      }

      const score = fit.pixelCount === 0 ? 0 : fit.sum / fit.pixelCount
      if (score < boxThreshold) {
        continue
      }

      if (!isSlantedLine(fit)) {
        candidates.push({
          x: fit.minX,
          y: fit.minY,
          width: boxWidth,
          height: boxHeight,
          score,
        })
        continue
      }

      const bounds = orientedBounds(fit.centerX, fit.centerY, fit.angle, fit.length, fit.thickness)
      candidates.push({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        score,
        rotation: { angle: fit.angle, length: fit.length, thickness: fit.thickness },
      })
    }
  }

  const expandedBoxes: PaddleOcrBox[] = []
  for (const candidate of candidates) {
    const expanded = unclipRegion(candidate, unclipRatio, width, height)
    if (expanded.width < minSize || expanded.height < minSize) {
      continue
    }
    expandedBoxes.push(expanded)
  }

  // The expansion is applied to every region independently, so two neighbouring
  // lines can grow into each other. Trim the stacked overlaps so adjacent lines
  // stay separate boxes instead of merging into one block.
  const boxes = separateStackedOverlaps(expandedBoxes, minSize)
  boxes.sort((left, right) => right.score - left.score)
  return boxes.slice(0, maxBoxes)
}

/**
 * Scale boxes from the probability-map space into the source image space.
 *
 * Args:
 *   boxes: Boxes in map pixels.
 *   scaleX: Horizontal map-to-image ratio.
 *   scaleY: Vertical map-to-image ratio.
 *
 * Returns:
 *   New boxes with scaled coordinates; the score is preserved.
 */
export function scalePaddleOcrBoxes(
  boxes: readonly PaddleOcrBox[],
  scaleX: number,
  scaleY: number,
): PaddleOcrBox[] {
  // The detector downsamples both axes by nearly the same factor, so the
  // oriented extents are scaled by the geometric mean. Scaling them
  // anisotropically would also rotate the baseline, which a single angle
  // cannot express.
  const scale = Math.sqrt(scaleX * scaleY)
  return boxes.map((box) => {
    const scaled: PaddleOcrBox = {
      x: box.x * scaleX,
      y: box.y * scaleY,
      width: box.width * scaleX,
      height: box.height * scaleY,
      score: box.score,
    }
    if (!box.rotation) {
      return scaled
    }
    return {
      ...scaled,
      rotation: {
        angle: box.rotation.angle,
        length: box.rotation.length * scale,
        thickness: box.rotation.thickness * scale,
      },
    }
  })
}

/**
 * Order boxes the way a human reads them: top to bottom, then left to right.
 *
 * Boxes whose vertical centers are within `rowTolerance` of each other are
 * grouped into the same text row, so slightly misaligned lines are still
 * ordered left to right instead of by their raw top edge. Rows are computed in
 * a single pass over the boxes sorted by their vertical center, and the final
 * order is a lexicographic order on `(row, x)`. The comparator is therefore
 * transitive, unlike one that compares the absolute distance between two
 * centers directly.
 *
 * Args:
 *   boxes: Boxes to order.
 *   rowTolerance: Maximum vertical distance, in pixels, for two boxes to be
 *     considered part of the same row. Defaults to `10`.
 *
 * Returns:
 *   A new array with the boxes in reading order.
 */
export function sortBoxesForReadingOrder(
  boxes: readonly PaddleOcrBox[],
  rowTolerance = 10,
): PaddleOcrBox[] {
  const byCenter = boxes
    .map((box, index) => ({ box, index, centerY: box.y + box.height / 2 }))
    .sort((left, right) => left.centerY - right.centerY || left.index - right.index)

  const rows = new Map<PaddleOcrBox, number>()
  const tolerance = rowTolerance > 0 ? rowTolerance : 0
  let row = 0
  let previousCenter: number | undefined

  for (const entry of byCenter) {
    if (previousCenter !== undefined && entry.centerY - previousCenter > tolerance) {
      row += 1
    }
    rows.set(entry.box, row)
    previousCenter = entry.centerY
  }

  return [...boxes].sort((left, right) => {
    const rowDelta = (rows.get(left) ?? 0) - (rows.get(right) ?? 0)
    return rowDelta !== 0 ? rowDelta : left.x - right.x
  })
}

/**
 * Decode a recognizer output with the CTC greedy decoder.
 *
 * Repeated classes are collapsed and the blank class is dropped, following the
 * standard CTC collapse rule. The class index is mapped to a character through
 * the dictionary and the configured offset: a class below the offset, or one
 * whose dictionary entry is missing, is skipped instead of producing a
 * fabricated character.
 *
 * Args:
 *   classIndices: Arg-max class index per time step.
 *   dictionary: Ordered characters of the recognizer, without the blank symbol.
 *   probabilities: Optional per-time-step probability of the selected class,
 *     used to compute the confidence.
 *   options: Optional blank index and dictionary offset.
 *
 * Returns:
 *   The decoded text and, when `probabilities` is supplied, the mean
 *   probability of the emitted characters. An all-blank output yields an empty
 *   text.
 */
export function decodeCTCGreedy(
  classIndices: ArrayLike<number>,
  dictionary: readonly string[],
  probabilities?: ArrayLike<number>,
  options: CTCDecodeOptions = {},
): CTCDecodeResult {
  const { text, confidence } = decodeCTCGreedyWithAlignment(
    classIndices,
    dictionary,
    probabilities,
    options,
  )

  return confidence === undefined ? { text } : { text, confidence }
}

/**
 * Decode a recognizer output with the CTC greedy decoder, keeping an alignment.
 *
 * The text and the mean confidence are bit-for-bit identical to
 * {@link decodeCTCGreedy}: the same repeated-class collapse and blank skipping
 * is applied. In addition, every emitted glyph gets a {@link CTCTokenAlignment}
 * record that maps its UTF-16 range in the decoded text to the run of time
 * steps it was collapsed from. A class below the offset, or one whose
 * dictionary entry is missing, is skipped exactly as in the plain decoder, so
 * no fabricated glyph enters the alignment.
 *
 * Args:
 *   classIndices: Arg-max class index per time step.
 *   dictionary: Ordered characters of the recognizer, without the blank symbol.
 *   probabilities: Optional per-time-step probability of the selected class,
 *     used to compute the confidence and the per-glyph confidence.
 *   options: Optional blank index and dictionary offset.
 *
 * Returns:
 *   The decoded text, the mean confidence when `probabilities` is supplied and
 *   one alignment record per emitted glyph.
 */
export function decodeCTCGreedyWithAlignment(
  classIndices: ArrayLike<number>,
  dictionary: readonly string[],
  probabilities?: ArrayLike<number>,
  options: CTCDecodeOptions = {},
): CTCDecodeWithAlignmentResult {
  const blankIndex = options.blankIndex ?? DEFAULT_CTC_DECODE_OPTIONS.blankIndex
  const characterOffset = options.characterOffset ?? DEFAULT_CTC_DECODE_OPTIONS.characterOffset

  let text = ''
  let probabilitySum = 0
  let emitted = 0
  const alignment: CTCTokenAlignment[] = []
  let previous = -1

  for (let step = 0; step < classIndices.length; step += 1) {
    const classIndex = classIndices[step] ?? blankIndex
    if (classIndex === previous) {
      continue
    }
    previous = classIndex

    if (classIndex === blankIndex) {
      continue
    }

    const characterIndex = classIndex - characterOffset
    if (characterIndex < 0 || characterIndex >= dictionary.length) {
      continue
    }

    const token = dictionary[characterIndex] ?? ''
    const endStepExclusive = runEndStep(classIndices, step, classIndex, blankIndex)
    const offset = text.length
    text += token
    emitted += 1

    if (!probabilities) {
      alignment.push({
        offset,
        length: token.length,
        classIndex,
        startStep: step,
        endStepExclusive,
      })
      continue
    }

    const confidence = probabilities[step] ?? 0
    let maxConfidence = confidence
    for (let index = step + 1; index < endStepExclusive; index += 1) {
      const value = probabilities[index] ?? 0
      if (value > maxConfidence) {
        maxConfidence = value
      }
    }

    probabilitySum += confidence
    alignment.push({
      offset,
      length: token.length,
      classIndex,
      startStep: step,
      endStepExclusive,
      confidence,
      maxConfidence,
    })
  }

  if (!probabilities || emitted === 0) {
    return { text, alignment }
  }

  return { text, confidence: probabilitySum / emitted, alignment }
}

/**
 * Find the exclusive end step of the consecutive run of a class.
 *
 * Args:
 *   classIndices: Arg-max class index per time step.
 *   start: First time step of the run.
 *   classIndex: Class index of the run.
 *   blankIndex: Class index of the CTC blank.
 *
 * Returns:
 *   The first time step after the run that carries a different class.
 */
function runEndStep(
  classIndices: ArrayLike<number>,
  start: number,
  classIndex: number,
  blankIndex: number,
): number {
  let end = start + 1
  while (end < classIndices.length && (classIndices[end] ?? blankIndex) === classIndex) {
    end += 1
  }

  return end
}

/**
 * Pair detected boxes with their recognized text.
 *
 * The recognizer runs once per detected box, so the two lists are positionally
 * aligned. Boxes whose recognition is empty or blank are dropped, so an empty
 * crop never becomes a text block.
 *
 * Args:
 *   boxes: Boxes in reading order.
 *   recognitions: Recognition result for each box, in the same order.
 *
 * Returns:
 *   One line per non-blank recognition, preserving the order of `boxes`.
 *
 * Raises:
 *   RangeError: When the two lists have different lengths.
 */
export function buildPaddleOcrTextLines(
  boxes: readonly PaddleOcrBox[],
  recognitions: readonly {
    readonly text: string
    readonly confidence?: number
    /** Application-defined enrichment attached by an additional-recognition strategy. */
    readonly additionalRecognition?: unknown
  }[],
): PaddleOcrTextLine[] {
  if (boxes.length !== recognitions.length) {
    throw new RangeError(`Received ${boxes.length} boxes but ${recognitions.length} recognitions`)
  }

  const lines: PaddleOcrTextLine[] = []

  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]
    const recognition = recognitions[index]
    if (!box || !recognition) {
      continue
    }
    if (recognition.text.trim() === '') {
      continue
    }

    lines.push({
      box,
      text: recognition.text,
      ...(recognition.confidence === undefined ? {} : { confidence: recognition.confidence }),
      ...(recognition.additionalRecognition === undefined
        ? {}
        : { additionalRecognition: recognition.additionalRecognition }),
    })
  }

  return lines
}

/** Default minimum recognition confidence a line must reach to be kept. */
export const DEFAULT_MIN_LINE_CONFIDENCE = 0.5

/** Default minimum box height, in pixels, a line must reach to be kept. */
export const DEFAULT_MIN_LINE_HEIGHT_PX = 10

/** Options that tune {@link filterPaddleOcrTextLines}. */
export interface FilterPaddleOcrTextLinesOptions {
  /**
   * Minimum recognition confidence a line must reach to be kept.
   *
   * Confidence is the mean character probability in the range from `0` to `1`.
   * A line without a reported confidence is treated as fully confident, so
   * filtering never drops a line merely because the recognizer omitted its
   * probability. Defaults to {@link DEFAULT_MIN_LINE_CONFIDENCE}.
   */
  readonly minConfidence?: number

  /**
   * Minimum box height, in pixels, a line must reach to be kept.
   *
   * Height is measured in the coordinate system of the recognized image, so a
   * box shorter than a plausible glyph is dropped as noise. Defaults to
   * {@link DEFAULT_MIN_LINE_HEIGHT_PX}.
   */
  readonly minHeightPx?: number
}

/**
 * Drop noisy lines from a recognition result.
 *
 * A line survives when its recognition confidence is at least `minConfidence`
 * and its box is at least `minHeightPx` tall. Lines that fail either check are
 * treated as recognition garbage: a low-confidence or very short box is far
 * more likely to be noise than a real text line.
 *
 * Args:
 *   lines: Recognized lines in reading order.
 *   options: Optional thresholds overriding the defaults.
 *
 * Returns:
 *   A new list with the noisy lines removed, preserving the order of `lines`.
 */
export function filterPaddleOcrTextLines(
  lines: readonly PaddleOcrTextLine[],
  options: FilterPaddleOcrTextLinesOptions = {},
): PaddleOcrTextLine[] {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_LINE_CONFIDENCE
  const minHeightPx = options.minHeightPx ?? DEFAULT_MIN_LINE_HEIGHT_PX

  return lines.filter(
    (line) => (line.confidence ?? 1) >= minConfidence && line.box.height >= minHeightPx,
  )
}

/**
 * Reduce a logits matrix to an arg-max class index and its probability.
 *
 * The recognizer output is a `timeSteps x classCount` matrix of scores. Only
 * the greedy decoder needs the winning class per step, so this helper keeps
 * that reduction pure and testable, independent of the tensor layout.
 *
 * Args:
 *   logits: Row-major scores of shape `timeSteps * classCount`.
 *   timeSteps: Number of time steps (columns of the matrix are the classes).
 *   classCount: Number of classes per time step.
 *   applySoftmax: Whether to treat the scores as logits and convert the winning
 *     score to a probability. When `false`, the raw score is used as-is (for
 *     outputs that already carry probabilities). Defaults to `true`.
 *
 * Returns:
 *   The winning class index per time step and the corresponding probability
 *   (or raw score) per time step.
 *
 * Raises:
 *   RangeError: When `logits` does not contain exactly `timeSteps * classCount`
 *     values, or when the dimensions are not positive integers.
 */
export function argmaxWithConfidence(
  logits: ArrayLike<number>,
  timeSteps: number,
  classCount: number,
  applySoftmax = true,
): { indices: number[]; probabilities: number[] } {
  if (
    !Number.isInteger(timeSteps) ||
    !Number.isInteger(classCount) ||
    timeSteps <= 0 ||
    classCount <= 0
  ) {
    throw new RangeError(
      `Logits dimensions must be positive integers, got ${timeSteps}x${classCount}`,
    )
  }
  if (logits.length !== timeSteps * classCount) {
    throw new RangeError(`Logits have ${logits.length} values, expected ${timeSteps * classCount}`)
  }

  const indices: number[] = []
  const probabilities: number[] = []

  for (let step = 0; step < timeSteps; step += 1) {
    const offset = step * classCount
    let bestIndex = 0
    let bestScore = logits[offset] ?? Number.NEGATIVE_INFINITY
    let sum = 0

    for (let classIndex = 0; classIndex < classCount; classIndex += 1) {
      const score = logits[offset + classIndex] ?? Number.NEGATIVE_INFINITY
      if (applySoftmax) {
        sum += Math.exp(score)
      }
      if (score > bestScore) {
        bestScore = score
        bestIndex = classIndex
      }
    }

    indices.push(bestIndex)
    // When softmax is requested but the whole row is non-finite (for example
    // all `-Infinity`), the normalization sum is zero; report a probability of
    // `0` instead of leaking `-Infinity`/`NaN` into the confidence.
    probabilities.push(applySoftmax ? (sum > 0 ? Math.exp(bestScore) / sum : 0) : bestScore)
  }

  return { indices, probabilities }
}
