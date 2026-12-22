/**
 * Quality evaluation of the geometric deskew candidates.
 *
 * This module owns the measurement half of the geometry normalization: it
 * scores a fitted skew model by the row-projection sharpness it produces, splits
 * that gain into horizontal bands, measures how much of the remap reads outside
 * the raster and checks that the remap is monotonic. It only reads the ink map
 * and the fitted model; the orchestration that fits the models, applies the
 * guards and remaps the raster lives in `normalizeImageGeometry.ts`, and the
 * remap itself lives in `deskewRemap.ts`.
 */

import { evaluateSkew, type SkewModel } from './skewModel.ts'

import { INK_OUTSIDE_VALUE, sampleVertical } from './deskewRemap.ts'

/**
 * Compute the row projection of the ink map after applying a skew model.
 *
 * Args:
 *   ink: Ink map as a row-major buffer.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   model: Fitted skew model.
 *   maxSlope: Largest absolute skew applied, as a slope.
 *
 * Returns:
 *   The summed ink of every row after the shear.
 */
export function shearedRowProjection(
  ink: Float64Array,
  width: number,
  height: number,
  model: SkewModel,
  maxSlope: number,
): Float64Array {
  const projection = new Float64Array(height)
  const centerX = (width - 1) / 2
  for (let y = 0; y < height; y += 1) {
    const skew = Math.max(-maxSlope, Math.min(maxSlope, evaluateSkew(model, y)))
    let rowSum = 0
    for (let x = 0; x < width; x += 1) {
      rowSum += sampleVertical(ink, width, height, x, y + skew * (x - centerX), INK_OUTSIDE_VALUE)
    }
    projection[y] = rowSum
  }
  return projection
}

/**
 * Measure how concentrated a row projection is over a row range.
 *
 * The sum of squared row values is maximal when the ink is packed into a few
 * rows, which is exactly the state a correct deskew produces for text lines.
 * Restricting the sum to `[from, to)` lets every candidate model be scored over
 * the same rows, so the comparison no longer depends on rows near the boundary
 * that one candidate could fill with duplicated edge pixels.
 *
 * Args:
 *   projection: Summed ink per row.
 *   from: First row of the range, inclusive.
 *   to: End of the range, exclusive.
 *
 * Returns:
 *   The sum of the squared row values inside the range.
 */
export function projectionSharpness(projection: Float64Array, from: number, to: number): number {
  let sum = 0
  for (let y = from; y < to; y += 1) {
    const value = projection[y] ?? 0
    sum += value * value
  }
  return sum
}

/**
 * Measure the fraction of remap samples whose source row falls outside the
 * raster.
 *
 * The vertical remap reads the source row `y + skew * (x - x_c)` for every
 * output pixel. A source row outside `[0, height - 1]` is where a
 * boundary-replicating sampler would copy an edge row; reporting the fraction
 * of such samples lets a reader judge whether a reported sharpness gain could
 * have been inflated by that replication.
 *
 * Args:
 *   model: Fitted skew model.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   maxSlope: Largest absolute skew applied, as a slope.
 *
 * Returns:
 *   The fraction of sampled pixels whose source row is outside the raster, in
 *   the range from `0` to `1`.
 */
export function outsideRasterFraction(
  model: SkewModel,
  width: number,
  height: number,
  maxSlope: number,
): number {
  const centerX = (width - 1) / 2
  let outside = 0
  let total = 0
  for (let y = 0; y < height; y += 1) {
    const skew = Math.max(-maxSlope, Math.min(maxSlope, evaluateSkew(model, y)))
    for (let x = 0; x < width; x += 1) {
      const source = y + skew * (x - centerX)
      if (source < 0 || source > height - 1) {
        outside += 1
      }
      total += 1
    }
  }
  return total === 0 ? 0 : outside / total
}

/**
 * Outcome of comparing one horizontal band before and after a shear.
 *
 * `gain` is the relative sharpness change of the band, or `NaN` when the band
 * carried no baseline ink and the metric is therefore unavailable. `retained`
 * tells whether the band still holds most of its ink after the shear: a band
 * that lost its ink because a line legitimately moved into a neighbouring band
 * is not a degradation, whereas a band that kept its ink but lost sharpness is.
 */
export interface BandMetric {
  /** Relative sharpness gain of the band, or `NaN` when unavailable. */
  readonly gain: number

  /** Whether the band still carries most of its baseline ink after the shear. */
  readonly retained: boolean
}

/**
 * Compare the top, middle and bottom third of a range before and after a shear.
 *
 * The overall gain can hide a correction that only improves the band the model
 * was fitted from, so the gain is recomputed per horizontal band of the common
 * comparison range. Each band is scored on its own rows, so a correction that
 * sharpens the whole page but smears the bottom third is visible instead of
 * being averaged away. A band whose baseline carries no ink has no meaningful
 * metric and is reported as `NaN` rather than as a fabricated zero.
 *
 * Args:
 *   baseline: Row projection of the unmodified page.
 *   sheared: Row projection after applying the skew model.
 *   from: First row of the common range, inclusive.
 *   to: End of the common range, exclusive.
 *
 * Returns:
 *   Three band metrics, ordered from the top band to the bottom one.
 */
export function bandMetrics(
  baseline: Float64Array,
  sheared: Float64Array,
  from: number,
  to: number,
): BandMetric[] {
  const bandCount = 3
  const span = to - from
  const metrics: BandMetric[] = []
  for (let band = 0; band < bandCount; band += 1) {
    const bandFrom = from + Math.floor((band * span) / bandCount)
    const bandTo = from + Math.floor(((band + 1) * span) / bandCount)
    let baselineSharpness = 0
    let shearedSharpness = 0
    let baselineInk = 0
    let shearedInk = 0
    for (let y = bandFrom; y < bandTo; y += 1) {
      const base = baseline[y] ?? 0
      const shearedValue = sheared[y] ?? 0
      baselineSharpness += base * base
      shearedSharpness += shearedValue * shearedValue
      baselineInk += base
      shearedInk += shearedValue
    }
    metrics.push({
      gain: baselineSharpness > 0 ? shearedSharpness / baselineSharpness - 1 : Number.NaN,
      retained: baselineInk > 0 && shearedInk >= 0.5 * baselineInk,
    })
  }
  return metrics
}

/**
 * Tell whether a skew model produces a strictly increasing vertical remap.
 *
 * The remap reads the source row `y + s(y) * (x - x_c)` for the output row
 * `y`. When that mapping does not strictly increase with `y` at an image edge,
 * two output rows read the same source rows and the correction folds the page
 * instead of straightening it, which would duplicate rows. The discrete output
 * rows are the only rows the remap actually samples, so checking every
 * consecutive pair at both edges is exact; the skew is clamped to `maxSlope`
 * first, exactly as the remap does, so a clamped segment is judged by the value
 * it really produces.
 *
 * Args:
 *   model: Fitted skew model.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   maxSlope: Largest absolute skew applied, as a slope.
 *
 * Returns:
 *   `true` when the source row strictly increases at both edges.
 */
export function isMonotonicRemap(
  model: SkewModel,
  width: number,
  height: number,
  maxSlope: number,
): boolean {
  const centerX = (width - 1) / 2
  const leftEdge = -centerX
  const rightEdge = width - 1 - centerX
  const clamp = (y: number): number =>
    Math.max(-maxSlope, Math.min(maxSlope, evaluateSkew(model, y)))

  let previousLeft = clamp(0) * leftEdge
  let previousRight = clamp(0) * rightEdge
  for (let y = 1; y < height; y += 1) {
    const skew = clamp(y)
    const currentLeft = y + skew * leftEdge
    const currentRight = y + skew * rightEdge
    if (currentLeft <= previousLeft || currentRight <= previousRight) {
      return false
    }
    previousLeft = currentLeft
    previousRight = currentRight
  }
  return true
}
