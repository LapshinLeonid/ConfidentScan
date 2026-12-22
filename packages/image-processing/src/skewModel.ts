/**
 * Robust skew model of the deskew stage.
 *
 * This module owns the second half of the geometry normalization: it turns the
 * per-line slope samples into skew models. It carries the robust outlier
 * rejection ({@link rejectSlopeOutliers}), the moving-median smoothing, the
 * linear and piecewise-linear fitters, the model evaluation and the comparison
 * of two models, together with the {@link SkewSample} contract and the internal
 * {@link SkewKnot}/{@link SkewModel} types. The winner selection and the raster
 * remap stay in `preprocessImage.ts`.
 */

import type { SkewKnotDiagnostics, SkewModelDiagnostics } from './preprocessingDiagnostics.ts'

import { median } from './median.ts'

/**
 * Number of median absolute deviations a line slope may differ from the median
 * slope before it is discarded as a gross outlier. The tracker occasionally
 * jumps between neighbouring rows and reports a physically impossible slope;
 * the robust median keeps the model from being dragged towards it.
 */
const SLOPE_OUTLIER_MAD = 3.5

/**
 * Largest difference between two skew models at which they are still treated as
 * the same correction. Used to skip the second sharpness check for a page whose
 * curved model does not differ from the straight one.
 */
const MODEL_EQUAL_EPSILON = 1e-3

/**
 * Slope of one traced line together with the row it was measured at.
 *
 * Exported so the robust outlier rejection can be unit tested directly; it is
 * not part of the module's public barrel.
 */
export interface SkewSample {
  /** Average row of the traced line. */
  readonly y: number

  /** Slope of the traced line as `dy/dx`. */
  readonly slope: number
}

/** A control point of the piecewise-linear skew model. */
interface SkewKnot {
  /** Row the control point applies to. */
  readonly y: number

  /** Skew slope (`dy/dx`) at that row. */
  readonly skew: number
}

/**
 * Piecewise-linear model of the skew as a function of the vertical position.
 *
 * A rotated page needs a constant skew (the linear special case of two knots),
 * while the perspective distortion of a photographed page makes the skew vary
 * with the row — the S-shaped profile of the reference photo cannot be
 * described by a single straight line. The model therefore stores a set of
 * control points, ordered by row, and interpolates linearly between them.
 */
export interface SkewModel {
  /** Control points, ordered by ascending row. Never empty. */
  readonly knots: readonly SkewKnot[]
}

/**
 * Evaluate a piecewise-linear skew model at a row.
 *
 * Args:
 *   model: Fitted skew model.
 *   y: Row to evaluate, possibly outside the fitted range.
 *
 * Returns:
 *   The skew slope (`dy/dx`) at that row. The control points normally span the
 *   whole page, so an in-page row is always interpolated; a row outside them is
 *   clamped to the nearest control point as a safety net for out-of-page
 *   queries.
 */
export function evaluateSkew(model: SkewModel, y: number): number {
  const first = model.knots[0]
  if (!first) {
    return 0
  }
  if (y <= first.y) {
    return first.skew
  }

  for (let index = 1; index < model.knots.length; index += 1) {
    const previous = model.knots[index - 1]
    const current = model.knots[index]
    if (!previous || !current) {
      continue
    }
    if (y <= current.y) {
      const span = current.y - previous.y
      if (span <= 1e-9) {
        return current.skew
      }
      const ratio = (y - previous.y) / span
      return previous.skew + (current.skew - previous.skew) * ratio
    }
  }

  const last = model.knots[model.knots.length - 1]
  return last ? last.skew : 0
}

/**
 * Find the largest absolute skew of a model across the page.
 *
 * Args:
 *   model: Fitted skew model.
 *   height: Image height in pixels.
 *
 * Returns:
 *   The largest absolute slope the model produces in the closed row range
 *   `[0, height - 1]`.
 */
export function maxAbsSkew(model: SkewModel, height: number): number {
  const steps = Math.max(1, Math.round(height / 4))
  let max = 0
  for (let index = 0; index <= steps; index += 1) {
    const y = (index / steps) * (height - 1)
    max = Math.max(max, Math.abs(evaluateSkew(model, y)))
  }
  return max
}

/**
 * Summarize a skew model for the public diagnostics.
 *
 * The diagnostics expose the skew as a straight line, so the piecewise model
 * is reported through the chord between its two page-edge values. For a linear
 * model this is exact; for a curved model it is the closest straight-line
 * description of the correction.
 *
 * Args:
 *   model: Fitted skew model.
 *   height: Image height in pixels.
 *   kind: Which model was fitted (`linear` or `piecewise`).
 *
 * Returns:
 *   The diagnostic view of the model: the intercept and slope of the chord
 *   between its extreme values, the model kind and its control points.
 */
export function toSkewModelDiagnostics(
  model: SkewModel,
  height: number,
  kind: 'linear' | 'piecewise',
): SkewModelDiagnostics {
  const last = Math.max(1, height - 1)
  const intercept = evaluateSkew(model, 0)
  const end = evaluateSkew(model, last)
  const knots: SkewKnotDiagnostics[] = model.knots.map((knot) => ({ y: knot.y, skew: knot.skew }))
  return { intercept, slope: (end - intercept) / last, kind, knots }
}

/**
 * Tell whether two skew models describe a materially different correction.
 *
 * A rotation is captured equally well by the linear and the piecewise model, so
 * the expensive sharpness check can be skipped for the second one when the two
 * agree everywhere on the page. Only a genuinely curved skew makes them differ
 * by more than {@link MODEL_EQUAL_EPSILON}.
 *
 * Args:
 *   a: First fitted model.
 *   b: Second fitted model.
 *   height: Image height in pixels.
 *
 * Returns:
 *   `true` when the two models differ by more than the tolerance at some row.
 */
export function modelsDiffer(a: SkewModel, b: SkewModel, height: number): boolean {
  const steps = Math.max(1, Math.round(height / 8))
  for (let index = 0; index <= steps; index += 1) {
    const y = (index / steps) * (height - 1)
    if (Math.abs(evaluateSkew(a, y) - evaluateSkew(b, y)) > MODEL_EQUAL_EPSILON) {
      return true
    }
  }
  return false
}

/**
 * Drop line samples whose slope is a gross outlier.
 *
 * A single mis-tracked line can jump between neighbouring rows and report a
 * slope that is physically impossible for the page (the reference photo shows
 * samples around `+0.1` where the real slope is near zero). The median
 * absolute deviation of the slopes is a robust scale estimate, so samples that
 * lie more than {@link SLOPE_OUTLIER_MAD} deviations from the median are
 * removed before the model is fitted. Fewer than two survivors are never
 * returned: when the rejection would leave too little to fit, the sample set is
 * kept unchanged.
 *
 * Args:
 *   samples: Slope of every traced line together with its average row.
 *
 * Returns:
 *   The samples that survive the rejection, in input order.
 */
export function rejectSlopeOutliers(samples: readonly SkewSample[]): SkewSample[] {
  if (samples.length < 3) {
    return [...samples]
  }

  const center = median(samples.map((sample) => sample.slope))
  const mad = median(samples.map((sample) => Math.abs(sample.slope - center)))
  const limit = SLOPE_OUTLIER_MAD * Math.max(mad, 1e-4)
  const inliers = samples.filter((sample) => Math.abs(sample.slope - center) <= limit)
  return inliers.length >= 2 ? inliers : [...samples]
}

/**
 * Smooth the per-line slopes with a moving median.
 *
 * Adjacent lines give noisier slope estimates than the whole page, so a small
 * moving median removes isolated flips without flattening a genuine trend. The
 * window grows with the number of samples so a two-line page stays linear. The
 * outermost samples keep their raw value, because a median over a window that
 * is clipped at the edge would pull a monotone trend towards the middle and
 * bias the correction near the top and bottom of the page.
 *
 * Args:
 *   samples: Samples ordered by ascending row.
 *
 * Returns:
 *   One smoothed slope per input sample, in the same order.
 */
function smoothSlopes(samples: readonly SkewSample[]): number[] {
  const radius = Math.max(0, Math.floor(samples.length / 4))
  if (radius === 0) {
    return samples.map((sample) => sample.slope)
  }

  return samples.map((sample, index) => {
    if (index - radius < 0 || index + radius > samples.length - 1) {
      return sample.slope
    }
    const window: number[] = []
    for (let cursor = index - radius; cursor <= index + radius; cursor += 1) {
      const value = samples[cursor]?.slope
      if (value !== undefined) {
        window.push(value)
      }
    }
    return median(window)
  })
}

/**
 * Fit the skew as a piecewise-linear function of the vertical position.
 *
 * Every traced line contributes one sample: its slope and its average row.
 * Gross slope outliers are rejected first, the survivors are smoothed with a
 * moving median, and the result becomes the control points of a piecewise
 * linear model. Two boundary control points extend the outermost segments to
 * the page edges so the model covers rows above the first and below the last
 * traced line. A single sample yields a constant model.
 *
 * Args:
 *   samples: Slope of every traced line together with its average row.
 *   height: Image height in pixels.
 *
 * Returns:
 *   The fitted model, or `null` when there is nothing to fit.
 */
export function fitSkewModel(samples: readonly SkewSample[], height: number): SkewModel | null {
  const inliers = rejectSlopeOutliers(samples)
  if (inliers.length === 0) {
    return null
  }
  if (inliers.length === 1) {
    const only = inliers[0]
    return only ? { knots: [{ y: only.y, skew: only.slope }] } : null
  }

  const sorted = [...inliers].sort((a, b) => a.y - b.y)
  const smoothed = smoothSlopes(sorted)
  const knots: SkewKnot[] = sorted.map((sample, index) => ({
    y: sample.y,
    skew: smoothed[index] ?? sample.slope,
  }))

  const first = knots[0]
  const second = knots[1]
  const last = knots[knots.length - 1]
  const penultimate = knots[knots.length - 2]
  if (first && second && first.y > 0) {
    const segment = (second.skew - first.skew) / Math.max(1e-6, second.y - first.y)
    knots.unshift({ y: 0, skew: first.skew + segment * (0 - first.y) })
  }
  if (last && penultimate && last.y < height - 1) {
    const segment = (last.skew - penultimate.skew) / Math.max(1e-6, last.y - penultimate.y)
    knots.push({ y: height - 1, skew: last.skew + segment * (height - 1 - last.y) })
  }

  return { knots }
}

/**
 * Fit the skew as a straight line (a rotated page without perspective).
 *
 * A robust Theil-Sen regression turns the per-line slopes into a linear model,
 * which is the correct description of a pure rotation and a useful fallback
 * when the page is too sparse to fit a curved model.
 *
 * Args:
 *   samples: Slope of every traced line together with its average row.
 *   height: Image height in pixels.
 *
 * Returns:
 *   The fitted model, or `null` when there is nothing to fit.
 */
export function fitLinearSkewModel(
  samples: readonly SkewSample[],
  height: number,
): SkewModel | null {
  const inliers = rejectSlopeOutliers(samples)
  const first = inliers[0]
  if (!first) {
    return null
  }

  const slopes: number[] = []
  for (let i = 0; i < inliers.length; i += 1) {
    for (let j = i + 1; j < inliers.length; j += 1) {
      const a = inliers[i]
      const b = inliers[j]
      if (!a || !b) {
        continue
      }
      const dy = b.y - a.y
      if (Math.abs(dy) > 1e-6) {
        slopes.push((b.slope - a.slope) / dy)
      }
    }
  }

  const slope = median(slopes)
  const intercept = median(inliers.map((sample) => sample.slope - slope * sample.y))
  const last = height - 1
  return {
    knots: [
      { y: 0, skew: intercept },
      { y: last, skew: intercept + slope * last },
    ],
  }
}
