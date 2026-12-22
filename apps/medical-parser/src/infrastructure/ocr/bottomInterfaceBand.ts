/**
 * Raster detection of the dark interface panel along the bottom of an image.
 *
 * A photographed discharge sometimes carries the dark bottom panel of the
 * screen (with a system clock) right under the light clinical text. This module
 * looks at the already grayscale RGBA raster the geometry stage produced and
 * fits a slanted boundary under which a wide, continuous dark band runs to the
 * bottom of the image, with a light area above it. The result is a pure,
 * read-only probe: no pixel is written, no crop is applied and no OCR is
 * re-run. It is only a low-level "candidate dark panel" hint, never a proof of
 * what a fragment means.
 *
 * The numeric thresholds are initial hypotheses of the detection, not learned
 * values. A raster that carries too little evidence yields `not-detected`, and
 * a detection that cannot run yields `unavailable`, so a caller never removes
 * content on a guess.
 */

import type {
  BottomInterfaceBand,
  BottomInterfaceBandDetection,
} from '@/domain/ocr/BottomInterfaceBand.ts'

/** Smallest median lightness the area just above the boundary must reach. */
const MIN_UPPER_MEDIAN = 140

/** Largest median lightness the area just below the boundary may carry. */
const MAX_LOWER_MEDIAN = 75

/** Smallest lightness drop across the boundary that counts as a panel edge. */
const MIN_CONTRAST = 70

/** Width of one raster strip, as a fraction of the raster width. */
const STRIP_WIDTH_RATIO = 0.016

/** Absolute floor of one raster strip width, in pixels. */
const MIN_STRIP_WIDTH_PX = 8

/** Height of the median windows, as a fraction of the raster height. */
const WINDOW_HEIGHT_RATIO = 0.008

/** Absolute floor of the median window height, in pixels. */
const MIN_WINDOW_HEIGHT_PX = 6

/** Fraction of the raster height below which the boundary search starts. */
const SEARCH_START_RATIO = 0.88

/** Fraction of the raster width the supported run must reach on the right. */
const MIN_RIGHT_END_RATIO = 0.96

/** Fraction of the raster width the supported run must span. */
const MIN_SUPPORTED_WIDTH_RATIO = 0.3

/** Smallest number of supporting strips a run must carry. */
const MIN_SUPPORTED_STRIPS = 8

/** Largest absolute residual of the fit, as a fraction of the raster height. */
const MAX_RESIDUAL_RATIO = 0.008

/** Largest median absolute residual of the fit, as a fraction of the height. */
const MEDIAN_RESIDUAL_RATIO = 0.004

/** Fraction of the raster height the boundary must stay inside at the bottom. */
const BOTTOM_BAND_RATIO = 0.12

/** One supporting strip together with the boundary it voted for. */
interface StripTransition {
  /** Horizontal center of the strip, in pixels. */
  readonly centerX: number

  /** Top of the dark window the strip voted for, in pixels. */
  readonly y: number

  /** Lightness drop across the boundary at {@link StripTransition.y}. */
  readonly contrast: number

  /** Median lightness above the boundary. */
  readonly upperMedian: number

  /** Median lightness below the boundary. */
  readonly lowerMedian: number
}

/**
 * Detect the dark interface band along the bottom of a grayscale raster.
 *
 * The raster is treated as read-only evidence. The bottom is split into
 * vertical strips; every strip searches for the row where the median lightness
 * drops from a light area to a dark one that runs to the bottom of the image.
 * A single continuous run of supporting strips must reach the right edge, be
 * wide enough and fit a straight boundary closely, with the boundary inside the
 * bottom part of the raster; otherwise nothing is reported.
 *
 * Args:
 *   data: RGBA pixel buffer of the straightened, already grayscale raster.
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *
 * Returns:
 *   The detection outcome: the fitted band, an ordinary absence, or the reason
 *   the detection could not run.
 */
export function detectBottomInterfaceBand(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): BottomInterfaceBandDetection {
  if (!isUsableRaster(data, width, height)) {
    return { status: 'unavailable', band: null, reason: 'invalid raster buffer' }
  }

  const window = Math.max(MIN_WINDOW_HEIGHT_PX, Math.round(WINDOW_HEIGHT_RATIO * height))
  const stripWidth = Math.max(MIN_STRIP_WIDTH_PX, Math.round(STRIP_WIDTH_RATIO * width))

  if (width < stripWidth || height < 4 * window) {
    return { status: 'not-detected', band: null, reason: 'raster too small for band detection' }
  }

  const yStart = Math.max(window, Math.round(SEARCH_START_RATIO * height))
  const yEnd = height - 2 * window

  if (yEnd < yStart) {
    return { status: 'not-detected', band: null, reason: 'no room below the search start' }
  }

  const strips = collectStrips(data, width, height, stripWidth, window, yStart, yEnd)
  const run = selectSupportedRun(strips, width, stripWidth)

  if (run === null) {
    return { status: 'not-detected', band: null, reason: 'no supported right-edge dark run' }
  }

  const fit = fitBoundary(run, strips)
  if (fit === null) {
    return { status: 'not-detected', band: null, reason: 'boundary does not fit a straight line' }
  }

  const { intercept, slope } = fit
  const xFrom = run.firstStart
  const xTo = run.lastEnd
  const residuals = run.indices.map((index) => {
    const transition = strips[index]!
    return Math.abs(transition.y - (intercept + slope * transition.centerX))
  })
  const maxResidual = Math.max(...residuals)
  const medianResidual = median(residuals)

  if (
    maxResidual > MAX_RESIDUAL_RATIO * height ||
    medianResidual > MEDIAN_RESIDUAL_RATIO * height
  ) {
    return { status: 'not-detected', band: null, reason: 'boundary residuals too large' }
  }

  const minBoundary = Math.min(intercept + slope * xFrom, intercept + slope * xTo)
  const maxBoundary = Math.max(intercept + slope * xFrom, intercept + slope * xTo)
  const lowerLimit = (1 - BOTTOM_BAND_RATIO) * height

  if (minBoundary < lowerLimit || maxBoundary > height || minBoundary < 0) {
    return { status: 'not-detected', band: null, reason: 'boundary outside the bottom band' }
  }

  const band: BottomInterfaceBand = {
    rasterWidth: width,
    rasterHeight: height,
    xFrom,
    xTo,
    intercept,
    slope,
    sampleCount: run.indices.length,
    medianResidual,
    maxResidual,
    upperMedian: median(run.indices.map((index) => strips[index]!.upperMedian)),
    lowerMedian: median(run.indices.map((index) => strips[index]!.lowerMedian)),
  }

  return { status: 'detected', band, reason: null }
}

/** Check that the buffer is a finite, well-formed RGBA raster. */
function isUsableRaster(data: Uint8ClampedArray, width: number, height: number): boolean {
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    return false
  }
  if (width <= 0 || height <= 0) {
    return false
  }
  return data.length >= width * height * 4
}

/**
 * Search every strip for the best dark transition and keep the ones found.
 *
 * Args:
 *   data: RGBA pixel buffer of the raster.
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *   stripWidth: Width of one strip in pixels.
 *   window: Height of the median windows in pixels.
 *   yStart: First row a transition may sit on, inclusive.
 *   yEnd: Last row a transition may sit on, inclusive.
 *
 * Returns:
 *   One transition per strip that found one, `null` for the others.
 */
function collectStrips(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  stripWidth: number,
  window: number,
  yStart: number,
  yEnd: number,
): (StripTransition | null)[] {
  const stripCount = Math.max(1, Math.floor(width / stripWidth))
  const strips: (StripTransition | null)[] = new Array<StripTransition | null>(stripCount).fill(
    null,
  )
  // The search only ever looks at rows from `yStart - window` down, so the
  // prefix histogram is built from there and one buffer is reused for every
  // strip instead of allocating a full-height array per strip.
  const firstRow = Math.max(0, yStart - window)
  const buffer = new Uint32Array((height - firstRow + 1) * 256)

  for (let index = 0; index < stripCount; index += 1) {
    const stripStart = index * stripWidth
    const stripEnd = index === stripCount - 1 ? width : stripStart + stripWidth
    strips[index] = findStripTransition(
      data,
      width,
      height,
      stripStart,
      stripEnd,
      window,
      yStart,
      yEnd,
      firstRow,
      buffer,
    )
  }

  return strips
}

/**
 * Find the strongest dark transition of one strip.
 *
 * A row qualifies when the median lightness above it is light, the median just
 * below it is dark, the drop is large enough and the median from the row to the
 * bottom of the raster stays dark. The last condition rejects a thin printed
 * line or an underline, under which the raster turns light again.
 */
function findStripTransition(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  stripStart: number,
  stripEnd: number,
  window: number,
  yStart: number,
  yEnd: number,
  firstRow: number,
  buffer: Uint32Array,
): StripTransition | null {
  const prefix = buildPrefixHistogram(data, width, stripStart, stripEnd, firstRow, height, buffer)
  let best: StripTransition | null = null

  for (let y = yStart; y <= yEnd; y += 1) {
    const upperMedian = windowMedian(prefix, y - window, y, firstRow)
    const lowerMedian = windowMedian(prefix, y, y + window, firstRow)

    if (upperMedian < MIN_UPPER_MEDIAN || lowerMedian > MAX_LOWER_MEDIAN) {
      continue
    }

    const contrast = upperMedian - lowerMedian
    if (contrast < MIN_CONTRAST) {
      continue
    }

    const belowMedian = windowMedian(prefix, y, height, firstRow)
    if (belowMedian > MAX_LOWER_MEDIAN) {
      continue
    }

    if (best === null || contrast > best.contrast) {
      best = {
        centerX: (stripStart + stripEnd - 1) / 2,
        y,
        contrast,
        upperMedian,
        lowerMedian,
      }
    }
  }

  return best
}

/**
 * Build the cumulative per-row lightness histogram of one strip into a buffer.
 *
 * The histogram of the rows `[firstRow, y)` is the entry at index `y -
 * firstRow`, so the median of any vertical window is a fixed 256-value
 * subtraction instead of a re-scan of the pixels. The caller supplies the
 * buffer so it can be reused across strips; it is cleared here.
 */
function buildPrefixHistogram(
  data: Uint8ClampedArray,
  width: number,
  stripStart: number,
  stripEnd: number,
  firstRow: number,
  height: number,
  buffer: Uint32Array,
): Uint32Array {
  buffer.fill(0)

  for (let y = firstRow; y < height; y += 1) {
    const base = (y - firstRow) * 256
    const nextBase = (y - firstRow + 1) * 256
    buffer.copyWithin(nextBase, base, base + 256)

    for (let x = stripStart; x < stripEnd; x += 1) {
      const value = data[(y * width + x) * 4] ?? 0
      const target = nextBase + value
      buffer[target] = (buffer[target] ?? 0) + 1
    }
  }

  return buffer
}

/** Compute the median lightness of the rows `[from, to)` from a prefix histogram. */
function windowMedian(prefix: Uint32Array, from: number, to: number, firstRow: number): number {
  const fromBase = (from - firstRow) * 256
  const toBase = (to - firstRow) * 256
  let total = 0

  for (let value = 0; value < 256; value += 1) {
    total += prefix[toBase + value]! - prefix[fromBase + value]!
  }

  if (total <= 0) {
    return Number.NaN
  }

  const half = total / 2
  let cumulative = 0

  for (let value = 0; value < 256; value += 1) {
    cumulative += prefix[toBase + value]! - prefix[fromBase + value]!
    if (cumulative >= half) {
      return value
    }
  }

  return 255
}

/** A contiguous run of supporting strips on the right edge. */
interface SupportedRun {
  /** Strip indices of the run, left to right. */
  readonly indices: number[]

  /** Left edge of the first strip, inclusive. */
  readonly firstStart: number

  /** Right edge of the last strip, exclusive. */
  readonly lastEnd: number
}

/**
 * Select the single reliable run of supporting strips that reaches the right.
 *
 * Only one run can satisfy the right-edge requirement; if more than one
 * candidate remains (an ambiguous page), no band is reported so the decision is
 * never based on a competing variant.
 */
function selectSupportedRun(
  strips: readonly (StripTransition | null)[],
  width: number,
  stripWidth: number,
): SupportedRun | null {
  const runs: SupportedRun[] = []
  let start = -1

  const stripStartOf = (index: number): number => index * stripWidth
  const stripEndOf = (index: number): number =>
    index === strips.length - 1 ? width : (index + 1) * stripWidth

  for (let index = 0; index <= strips.length; index += 1) {
    const supported = index < strips.length && strips[index] !== null

    if (supported && start < 0) {
      start = index
    } else if (!supported && start >= 0) {
      const lastIndex = index - 1
      runs.push({
        indices: range(start, lastIndex),
        firstStart: stripStartOf(start),
        lastEnd: stripEndOf(lastIndex),
      })
      start = -1
    }
  }

  const eligible = runs.filter((run) => {
    const runWidth = run.lastEnd - run.firstStart
    return (
      run.lastEnd >= MIN_RIGHT_END_RATIO * width &&
      runWidth >= MIN_SUPPORTED_WIDTH_RATIO * width &&
      run.indices.length >= MIN_SUPPORTED_STRIPS
    )
  })

  return eligible.length === 1 ? eligible[0]! : null
}

/** Fit `y = intercept + slope * x` to the transitions of a run by least squares. */
function fitBoundary(
  run: SupportedRun,
  strips: readonly (StripTransition | null)[],
): { readonly intercept: number; readonly slope: number } | null {
  const points = run.indices.map((index) => strips[index]!)
  const count = points.length

  if (count < 2) {
    return null
  }

  let sumX = 0
  let sumY = 0
  for (const point of points) {
    sumX += point.centerX
    sumY += point.y
  }

  const meanX = sumX / count
  const meanY = sumY / count
  let covariance = 0
  let variance = 0

  for (const point of points) {
    const dx = point.centerX - meanX
    covariance += dx * (point.y - meanY)
    variance += dx * dx
  }

  if (variance <= 0) {
    return null
  }

  const slope = covariance / variance
  const intercept = meanY - slope * meanX

  if (!Number.isFinite(slope) || !Number.isFinite(intercept)) {
    return null
  }

  return { intercept, slope }
}

/** Median of a non-empty list of numbers. */
function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0
  }

  const sorted = [...values].sort((left, right) => left - right)
  const middle = sorted.length >> 1

  if (sorted.length % 2 === 1) {
    return sorted[middle]!
  }

  return (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Build the inclusive integer range `[from, to]`. */
function range(from: number, to: number): number[] {
  const values: number[] = []
  for (let value = from; value <= to; value += 1) {
    values.push(value)
  }
  return values
}

export type {
  BottomInterfaceBand,
  BottomInterfaceBandDetection,
  BottomInterfaceBandStatus,
} from '@/domain/ocr/BottomInterfaceBand.ts'

/**
 * Try the original full-raster probe first. A photographed screen can occupy
 * only part of that raster; in that case measure the same boundary in one
 * dominant light window. This window is never handed to either OCR engine.
 */
export function detectBottomInterfaceBandInRaster(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): BottomInterfaceBandDetection {
  const full = detectBottomInterfaceBand(data, width, height)
  if (full.status !== 'not-detected') {
    return full
  }

  const window = findLightWindow(data, width, height)
  if (!window) {
    return full
  }

  const local = new Uint8ClampedArray(window.width * window.height * 4)
  for (let y = 0; y < window.height; y += 1) {
    const start = ((window.y + y) * width + window.x) * 4
    local.set(data.subarray(start, start + window.width * 4), y * window.width * 4)
  }
  const result = detectBottomInterfaceBand(local, window.width, window.height)
  if (!result.band) {
    return { ...full, reason: `${full.reason}; light window: ${result.reason}` }
  }

  const band = result.band
  return {
    status: 'detected',
    reason: null,
    band: {
      ...band,
      rasterWidth: width,
      rasterHeight: height,
      xFrom: band.xFrom + window.x,
      xTo: band.xTo + window.x,
      intercept: band.intercept + window.y - band.slope * window.x,
      window,
    },
  }
}

interface Interval {
  readonly from: number
  readonly to: number
}

/** Reject separate substantial runs, rather than joining unrelated light areas. */
function dominantInterval(support: readonly boolean[], minimum: number): Interval | null {
  const runs: Interval[] = []
  let from = -1
  for (let i = 0; i <= support.length; i += 1) {
    if (support[i] && from < 0) {
      from = i
    } else if (!support[i] && from >= 0) {
      runs.push({ from, to: i })
      from = -1
    }
  }
  runs.sort((a, b) => b.to - b.from - (a.to - a.from))
  const best = runs[0]
  if (!best || best.to - best.from < minimum) {
    return null
  }
  const competing = runs.slice(1).reduce((sum, run) => sum + run.to - run.from, 0)
  return competing <= 0.25 * (best.to - best.from) ? best : null
}

function findLightWindow(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): BottomInterfaceBand['window'] | null {
  const rows: boolean[] = []
  for (let y = 0; y < height; y += 1) {
    let light = 0
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4]! > 110) {
        light += 1
      }
    }
    rows.push(light > 0.35 * width)
  }
  const vertical = dominantInterval(rows, 0.2 * height)
  if (!vertical) {
    return null
  }

  const lightHeight = vertical.to - vertical.from
  const counts = new Uint32Array(width)
  for (let y = vertical.from; y < vertical.to; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4]! > 110) {
        counts[x] = counts[x]! + 1
      }
    }
  }
  const horizontal = dominantInterval(
    Array.from(counts, (count) => count > 0.5 * lightHeight),
    0.3 * width,
  )
  if (!horizontal) {
    return null
  }

  const lightWidth = horizontal.to - horizontal.from
  const lightPixels = counts.slice(horizontal.from, horizontal.to).reduce((sum, n) => sum + n, 0)
  if (lightPixels < 0.65 * lightWidth * lightHeight) {
    return null
  }

  const bottom = Math.min(height, vertical.to + Math.max(12, Math.round(0.04 * lightHeight)))
  if (bottom - vertical.to < 12) {
    return null
  }
  // No point in rerunning an identical probe.
  if (vertical.from === 0 && bottom === height && lightWidth === width) {
    return null
  }
  return {
    x: horizontal.from,
    y: vertical.from,
    width: lightWidth,
    height: bottom - vertical.from,
  }
}
