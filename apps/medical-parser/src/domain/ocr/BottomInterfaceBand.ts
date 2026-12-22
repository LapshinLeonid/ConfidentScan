import type { TextBounds } from '@/domain/document/TextBounds.ts'

/**
 * Raster evidence of a dark interface panel along the bottom of an image.
 *
 * A photographed discharge sometimes carries the dark bottom panel of the
 * screen (with a system clock) right under the clinical text. The panel is a
 * low-level raster hint only: it never proves what a fragment means, it only
 * tells a later stage where a dark band under a light area starts. All
 * coordinates are expressed in the straightened raster that the OCR blocks are
 * reported in, so a block can be compared with the band directly.
 *
 * The payload carries only numbers: no pixels, no recognized text and no
 * medical content.
 */

/**
 * Outcome of the bottom-interface-band detection.
 *
 * `detected` carries the fitted band, `not-detected` is the ordinary case of a
 * page without such a panel, and `unavailable` means the detection could not
 * run at all (for example because preprocessing was disabled). A `not-detected`
 * outcome is never an error.
 */
export type BottomInterfaceBandStatus = 'detected' | 'not-detected' | 'unavailable'

/**
 * A fitted dark interface band under a light area at the bottom of a raster.
 *
 * The top boundary of the band is the line `boundaryY(x) = intercept + slope *
 * x`; every coordinate is in pixels of the straightened raster whose size is
 * {@link BottomInterfaceBand.rasterWidth} by
 * {@link BottomInterfaceBand.rasterHeight}, the same system the OCR blocks use.
 */
export interface BottomInterfaceBand {
  /** Local measurement window, absent for a full-raster detection. Coordinates
   * of the fitted line and supported interval always remain global. */
  readonly window?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }

  /** Width of the raster the band was fitted in, in pixels. */
  readonly rasterWidth: number

  /** Height of the raster the band was fitted in, in pixels. */
  readonly rasterHeight: number

  /** Left edge of the supported x-interval, inclusive, in pixels. */
  readonly xFrom: number

  /** Right edge of the supported x-interval, exclusive, in pixels. */
  readonly xTo: number

  /** Boundary value at `x = 0`, so `boundaryY(x) = intercept + slope * x`. */
  readonly intercept: number

  /** Boundary slope, in pixels of y per pixel of x. */
  readonly slope: number

  /** Number of supporting raster strips the band was fitted from. */
  readonly sampleCount: number

  /** Median absolute residual of the fit, in pixels. */
  readonly medianResidual: number

  /** Largest absolute residual of the fit, in pixels. */
  readonly maxResidual: number

  /** Median lightness above the boundary across the supporting strips. */
  readonly upperMedian: number

  /** Median lightness below the boundary across the supporting strips. */
  readonly lowerMedian: number
}

/**
 * Result of the bottom-interface-band detection.
 *
 * The `status` distinguishes a fitted band, the ordinary absence of a panel and
 * a detection that could not run, so a caller never mistakes a skipped
 * detection for a page without a panel. `band` is present only when the status
 * is `detected`, and `reason` explains every non-detected outcome.
 */
export interface BottomInterfaceBandDetection {
  /** Outcome of the detection. */
  readonly status: BottomInterfaceBandStatus

  /** Fitted band, or `null` when nothing was detected. */
  readonly band: BottomInterfaceBand | null

  /** Human-readable reason of the outcome, or `null` when a band was fitted. */
  readonly reason: string | null
}

const COVERAGE_SECTIONS = 32

/**
 * Measure the fraction of a bounding box that lies on the fitted band.
 *
 * The box is sampled at {@link COVERAGE_SECTIONS} vertical sections; a section
 * counts when its center falls inside the supported x-interval and the part of
 * the box below the boundary `y = intercept + slope * x` is accumulated. A
 * degenerate or non-finite box yields `0`, so an unusable geometry can never
 * produce a confident coverage.
 */
export function coverageUnderBand(bounds: TextBounds, band: BottomInterfaceBand): number {
  const { x, y, width, height } = bounds

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return 0
  }

  let covered = 0

  for (let section = 0; section < COVERAGE_SECTIONS; section += 1) {
    const left = x + (width * section) / COVERAGE_SECTIONS
    const right = x + (width * (section + 1)) / COVERAGE_SECTIONS
    const centerX = (left + right) / 2

    if (centerX < band.xFrom || centerX >= band.xTo) {
      continue
    }

    const boundaryY = band.intercept + band.slope * centerX
    const belowTop = Math.max(y, boundaryY)
    const belowBottom = band.window
      ? Math.min(y + height, band.window.y + band.window.height)
      : y + height

    if (belowBottom > belowTop) {
      covered += (right - left) * (belowBottom - belowTop)
    }
  }

  return covered / (width * height)
}
