/**
 * Geometric text-line search of the deskew stage.
 *
 * This module owns the first half of the geometry normalization: it builds the
 * ink map by subtracting the local background, reduces it to per-window column
 * profiles, finds the text-line peaks and follows every line across the page,
 * then estimates each traced line's robust slope and residual. It carries the
 * thresholds of that search ({@link MIN_ROW_INK_FRACTION},
 * {@link LINE_RESIDUAL_FRACTION}) and its internal types ({@link ColumnProfile},
 * {@link TracedLine}). The skew model that consumes the resulting samples lives
 * in `skewModel.ts`; the winner selection and the raster remap stay in
 * `preprocessImage.ts`.
 */

import { median } from './median.ts'

/**
 * Minimal ink a row must carry, as a fraction of a fully black window row, to
 * be treated as text. Real text rows cover far more of the window than the
 * isolated dark pixels of speckle noise or of a faint gradient.
 */
const MIN_ROW_INK_FRACTION = 0.05

/**
 * Largest allowed median residual of a traced line, as a fraction of the
 * tracing window width. A smooth text line stays well below it, a trajectory
 * assembled from noise exceeds it.
 */
const LINE_RESIDUAL_FRACTION = 0.15

/** A vertical strip of the ink map reduced to a per-row ink profile. */
interface ColumnProfile {
  /** Horizontal center of the strip in pixels. */
  readonly centerX: number

  /** Number of columns the strip covers. */
  readonly width: number

  /** Summed ink of each row within the strip, indexed by row. */
  readonly values: Float64Array
}

/** A text line followed from the left edge of the image to the right one. */
interface TracedLine {
  /** Sampled points of the line, ordered left to right. */
  readonly points: { readonly x: number; readonly y: number }[]
}

/**
 * Build the ink map of a grayscale image by subtracting the local background.
 *
 * The local background is the mean luminance over a square window, computed
 * with a summed-area table so the cost stays linear in the number of pixels
 * regardless of the window size. Subtracting it keeps the ink map robust to
 * uneven illumination and to gradients across the page. The background is not
 * materialized, so a single full-frame buffer is allocated.
 *
 * Args:
 *   luminance: Grayscale image as a row-major buffer.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *
 * Returns:
 *   The amount of ink of every pixel as a row-major buffer; never negative.
 */
export function computeInkMap(
  luminance: Float64Array,
  width: number,
  height: number,
): Float64Array {
  const windowSize = Math.max(3, Math.round(Math.min(width, height) / 12))
  const stride = width + 1
  const integral = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0
    for (let x = 0; x < width; x += 1) {
      rowSum += luminance[y * width + x] ?? 0
      integral[(y + 1) * stride + (x + 1)] = (integral[y * stride + (x + 1)] ?? 0) + rowSum
    }
  }

  const half = Math.max(0, Math.floor(windowSize / 2))
  const ink = new Float64Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - half)
    const bottom = Math.min(height - 1, y + half)
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - half)
      const right = Math.min(width - 1, x + half)
      const area = (right - left + 1) * (bottom - top + 1)
      const sum =
        (integral[(bottom + 1) * stride + (right + 1)] ?? 0) -
        (integral[top * stride + (right + 1)] ?? 0) -
        (integral[(bottom + 1) * stride + left] ?? 0) +
        (integral[top * stride + left] ?? 0)
      const background = sum / area
      const value = luminance[y * width + x] ?? 0
      ink[y * width + x] = Math.max(0, background - value)
    }
  }
  return ink
}

/**
 * Reduce the ink map to a per-row profile inside vertical windows.
 *
 * Each window sums the ink of its columns, so text lines stand out as peaks in
 * the profile even when the strokes are broken into individual characters.
 *
 * Args:
 *   ink: Ink map as a row-major buffer.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   windowWidth: Width of every window in pixels.
 *
 * Returns:
 *   One profile per window, ordered left to right.
 */
export function computeColumnProfiles(
  ink: Float64Array,
  width: number,
  height: number,
  windowWidth: number,
): ColumnProfile[] {
  const step = Math.max(1, Math.round(windowWidth))
  const profiles: ColumnProfile[] = []
  for (let startX = 0; startX < width; startX += step) {
    const endX = Math.min(width, startX + step)
    const values = new Float64Array(height)
    for (let y = 0; y < height; y += 1) {
      let sum = 0
      for (let x = startX; x < endX; x += 1) {
        sum += ink[y * width + x] ?? 0
      }
      values[y] = sum
    }
    profiles.push({ centerX: (startX + endX - 1) / 2, width: endX - startX, values })
  }
  return profiles
}

/**
 * Find the rows that locally maximize an ink profile.
 *
 * Args:
 *   values: Profile indexed by row.
 *   threshold: Minimal value for a row to be considered a peak.
 *   minSpacing: Minimal distance between two accepted peaks.
 *
 * Returns:
 *   The accepted peak rows, ordered top to bottom.
 */
function findProfilePeaks(values: Float64Array, threshold: number, minSpacing: number): number[] {
  const height = values.length
  const candidates: number[] = []
  for (let y = 0; y < height; y += 1) {
    const value = values[y] ?? 0
    if (value < threshold) {
      continue
    }
    const left = y > 0 ? (values[y - 1] ?? 0) : Number.NEGATIVE_INFINITY
    const right = y < height - 1 ? (values[y + 1] ?? 0) : Number.NEGATIVE_INFINITY
    if (value < left || value < right) {
      continue
    }
    candidates.push(y)
  }

  candidates.sort((a, b) => (values[b] ?? 0) - (values[a] ?? 0))
  const selected: number[] = []
  for (const candidate of candidates) {
    if (selected.every((chosen) => Math.abs(chosen - candidate) >= minSpacing)) {
      selected.push(candidate)
    }
  }
  selected.sort((a, b) => a - b)
  return selected
}

/**
 * Find the strongest row of a profile within a band around a position.
 *
 * Args:
 *   profile: Profile to search.
 *   height: Image height in pixels.
 *   centerY: Row the band is centered on.
 *   band: Half-height of the search band in pixels.
 *   threshold: Minimal value a row must exceed to be accepted.
 *   radius: Half-height of the window used to refine the peak position.
 *
 * Returns:
 *   The ink-weighted center of the strongest peak, which is sub-pixel accurate
 *   and therefore far steadier than the arg-max row, or `-1` when no row
 *   reaches the threshold.
 */
function findPeakRow(
  profile: ColumnProfile,
  height: number,
  centerY: number,
  band: number,
  threshold: number,
  radius: number,
): number {
  const low = Math.max(0, Math.round(centerY) - band)
  const high = Math.min(height - 1, Math.round(centerY) + band)
  let bestY = -1
  let bestValue = threshold
  for (let y = low; y <= high; y += 1) {
    const value = profile.values[y] ?? 0
    if (value > bestValue) {
      bestValue = value
      bestY = y
    }
  }
  if (bestY < 0) {
    return -1
  }

  const refineLow = Math.max(0, bestY - radius)
  const refineHigh = Math.min(height - 1, bestY + radius)
  let weightedSum = 0
  let weightTotal = 0
  for (let y = refineLow; y <= refineHigh; y += 1) {
    const value = profile.values[y] ?? 0
    weightedSum += value * y
    weightTotal += value
  }
  return weightTotal > 0 ? weightedSum / weightTotal : bestY
}

/**
 * Measure how far a traced line deviates from its own robust fit.
 *
 * A genuine text line is smooth, so the median distance between the traced
 * points and their Theil-Sen fit is small. A trajectory assembled from noise
 * wanders between the peaks of neighbouring rows and has a large residual,
 * which lets the caller reject it.
 *
 * Args:
 *   points: Traced points of the line.
 *
 * Returns:
 *   The median absolute residual in pixels.
 */
function lineResidual(points: readonly { readonly x: number; readonly y: number }[]): number {
  const slope = estimateLineSlope(points)
  const intercept = median(points.map((point) => point.y - slope * point.x))
  const residuals = points.map((point) => Math.abs(point.y - (slope * point.x + intercept)))
  return median(residuals)
}

/**
 * Follow every text line across the page.
 *
 * The tracker starts from the window with the strongest row, so a blank margin
 * at the edge does not hide the text, and follows each line both to the right
 * and to the left. Each step looks for the strongest peak within a band around
 * the previous position, so the trajectory follows the actual baseline instead
 * of jumping to a neighbouring line.
 *
 * To reject geometry estimated from noise, a candidate must pass three guards:
 * its peak row must carry a meaningful fraction of the window's ink
 * ({@link MIN_ROW_INK_FRACTION}), every tracked step must still reach that ink
 * floor, and the finished line must be smooth (see {@link lineResidual}). A
 * page whose rows are all below the ink floor — for example a blank page with
 * speckle noise — yields no lines at all.
 *
 * Args:
 *   profiles: Column profiles ordered left to right.
 *   height: Image height in pixels.
 *   maxSlope: Largest slope the tracker allows between two windows.
 *   windowWidth: Width of the tracing windows in pixels.
 *
 * Returns:
 *   The traced lines that span at least three windows and are smooth.
 */
export function traceTextLines(
  profiles: readonly ColumnProfile[],
  height: number,
  maxSlope: number,
  windowWidth: number,
): TracedLine[] {
  const reference = profiles[0]
  if (!reference) {
    return []
  }

  const minPeakInk = MIN_ROW_INK_FRACTION * reference.width * 255

  let startIndex = 0
  let startMax = 0
  for (let index = 0; index < profiles.length; index += 1) {
    const values = profiles[index]?.values
    if (!values) {
      continue
    }
    let maxValue = 0
    for (const value of values) {
      if (value > maxValue) {
        maxValue = value
      }
    }
    if (maxValue > startMax) {
      startMax = maxValue
      startIndex = index
    }
  }
  if (startMax < minPeakInk) {
    return []
  }

  const startProfile = profiles[startIndex]
  if (!startProfile) {
    return []
  }

  const minSpacing = Math.max(2, Math.round(height / 40))
  const peakThreshold = Math.max(startMax * 0.2, minPeakInk)
  const peaks = findProfilePeaks(startProfile.values, peakThreshold, minSpacing)
  const lines: TracedLine[] = peaks.map((y) => ({ points: [{ x: startProfile.centerX, y }] }))
  if (lines.length === 0) {
    return []
  }

  const trackThreshold = minPeakInk * 0.6
  // Horizontal spacing between adjacent windows, which bounds how far a line
  // may drift from one window to the next.
  const step =
    profiles.length > 1
      ? Math.abs((profiles[1]?.centerX ?? 0) - (profiles[0]?.centerX ?? 0))
      : windowWidth
  // A line may drift by at most the maximum skew per window, plus a small
  // continuity allowance. The allowance is deliberately smaller than the row
  // spacing so a line can never jump onto its neighbour.
  const band = Math.max(2, Math.round(maxSlope * step)) + Math.max(2, Math.round(minSpacing * 0.5))
  const refineRadius = Math.max(1, Math.floor(minSpacing / 2))

  // Predict the row the line continues on by extrapolating its running slope.
  // Anchoring the search band on the prediction, instead of on the last point,
  // keeps a curved line on track and stops the tracker from jumping to a
  // neighbouring row when the current peak fades.
  const predictRow = (
    points: readonly { readonly x: number; readonly y: number }[],
    direction: 1 | -1,
  ): number => {
    if (direction === 1) {
      const last = points[points.length - 1]
      const previous = points[points.length - 2]
      if (!last) {
        return -1
      }
      if (!previous) {
        return last.y
      }
      const dx = last.x - previous.x
      return Math.abs(dx) < 1e-6 ? last.y : last.y + ((last.y - previous.y) / dx) * step
    }
    const first = points[0]
    const second = points[1]
    if (!first) {
      return -1
    }
    if (!second) {
      return first.y
    }
    const dx = second.x - first.x
    return Math.abs(dx) < 1e-6 ? first.y : first.y - ((second.y - first.y) / dx) * step
  }

  for (let index = startIndex + 1; index < profiles.length; index += 1) {
    const profile = profiles[index]
    if (!profile) {
      continue
    }
    for (const line of lines) {
      const predicted = predictRow(line.points, 1)
      if (predicted < 0) {
        continue
      }
      const next = findPeakRow(profile, height, predicted, band, trackThreshold, refineRadius)
      if (next >= 0) {
        line.points.push({ x: profile.centerX, y: next })
      }
    }
  }

  for (let index = startIndex - 1; index >= 0; index -= 1) {
    const profile = profiles[index]
    if (!profile) {
      continue
    }
    for (const line of lines) {
      const predicted = predictRow(line.points, -1)
      if (predicted < 0) {
        continue
      }
      const next = findPeakRow(profile, height, predicted, band, trackThreshold, refineRadius)
      if (next >= 0) {
        line.points.unshift({ x: profile.centerX, y: next })
      }
    }
  }

  const maxResidual = Math.max(1.5, windowWidth * LINE_RESIDUAL_FRACTION)
  return lines.filter((line) => line.points.length >= 3 && lineResidual(line.points) <= maxResidual)
}

/**
 * Estimate the slope of a traced line with the Theil-Sen estimator.
 *
 * The median of the pairwise slopes is used instead of a least-squares fit so
 * that a single mis-tracked window does not skew the estimate.
 *
 * Args:
 *   points: Traced points of the line, ordered left to right.
 *
 * Returns:
 *   The robust slope of the line as `dy/dx`.
 */
export function estimateLineSlope(
  points: readonly { readonly x: number; readonly y: number }[],
): number {
  const slopes: number[] = []
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const a = points[i]
      const b = points[j]
      if (!a || !b) {
        continue
      }
      const dx = b.x - a.x
      if (Math.abs(dx) > 1e-6) {
        slopes.push((b.y - a.y) / dx)
      }
    }
  }
  return median(slopes)
}
