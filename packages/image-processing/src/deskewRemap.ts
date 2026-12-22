/**
 * Vertical remap of the deskew stage.
 *
 * This module owns the raster transformation of the geometry normalization:
 * the fractional-row sampler and the remap that straightens a luminance buffer
 * with a fitted skew model. The candidate scoring that decides whether a model
 * is applied lives in `deskewCandidates.ts`; the orchestration that fits the
 * models and selects the winner lives in `normalizeImageGeometry.ts`.
 */

import { evaluateSkew, type SkewModel } from './skewModel.ts'

/** Luminance value used outside the raster: the white background of a scan. */
export const LUMINANCE_OUTSIDE_VALUE = 255

/** Ink value used outside the raster: no ink at all. */
export const INK_OUTSIDE_VALUE = 0

/**
 * Sample a column of a row-major buffer at a fractional row.
 *
 * The sampler keeps the semantics of the buffer it reads: a sample inside the
 * raster is the linear interpolation between the two enclosing rows (and the
 * exact value at the last row), while a sample outside the raster returns a
 * caller-provided neutral value instead of replicating the nearest boundary
 * row. A luminance buffer uses white (`255`) as that neutral value and an ink
 * map uses no ink (`0`), so a shear never fabricates text beyond the original
 * frame and never copies a dark boundary row into a vertical stripe.
 *
 * Args:
 *   source: Row-major buffer to sample.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   x: Column to sample.
 *   y: Fractional row to sample.
 *   outsideValue: Value returned when the row falls outside the raster.
 *
 * Returns:
 *   The linearly interpolated value, or `outsideValue` outside the raster.
 */
export function sampleVertical(
  source: Float64Array,
  width: number,
  height: number,
  x: number,
  y: number,
  outsideValue: number,
): number {
  if (!Number.isFinite(y) || y < 0 || y > height - 1) {
    return outsideValue
  }
  const y0 = Math.floor(y)
  const y1 = Math.min(height - 1, y0 + 1)
  const fraction = y - y0
  const a = source[y0 * width + x] ?? outsideValue
  const b = source[y1 * width + x] ?? outsideValue
  return a + fraction * (b - a)
}

/**
 * Straighten the luminance buffer with a vertical remap.
 *
 * The source row of an output pixel is `y' + s(y') * (x - x_c)`, where `x_c`
 * is the horizontal center of the image and `s` is the fitted skew. A text
 * line that slants as `y = y_0 + s * (x - x_c)` therefore lands on the single
 * row `y_0`, while the center column stays fixed. Because only the row changes
 * and the column is kept, the sample is a one-dimensional interpolation.
 *
 * Args:
 *   luminance: Grayscale image as a row-major buffer; replaced in place.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   model: Fitted skew model.
 *   maxSlope: Largest absolute skew applied, as a slope.
 */
export function applyDeskewRemap(
  luminance: Float64Array,
  width: number,
  height: number,
  model: SkewModel,
  maxSlope: number,
): void {
  const output = new Float64Array(width * height)
  const centerX = (width - 1) / 2
  for (let y = 0; y < height; y += 1) {
    const skew = Math.max(-maxSlope, Math.min(maxSlope, evaluateSkew(model, y)))
    for (let x = 0; x < width; x += 1) {
      output[y * width + x] = sampleVertical(
        luminance,
        width,
        height,
        x,
        y + skew * (x - centerX),
        LUMINANCE_OUTSIDE_VALUE,
      )
    }
  }
  luminance.set(output)
}
