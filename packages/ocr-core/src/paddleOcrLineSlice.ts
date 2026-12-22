/**
 * Pure geometry for re-reading a fragment of a recognized line.
 *
 * A slice is expressed as fractions of a line's length *along its baseline*,
 * not of its axis-aligned bounding rectangle, so a fragment of a slanted line
 * follows the line's direction. The module turns such a fraction pair into the
 * working-image crop box the raster can draw: an oriented rectangle shifted
 * along the baseline and surrounded by its axis-aligned envelope, which is what
 * the existing rotated-crop path of the raster consumes.
 *
 * The module never performs any I/O; it is a pure transformation so the
 * geometry can be tested with synthetic boxes.
 */

import type { RasterCropBox } from '@confidentscan/image-processing'

import type { PaddleOcrBox } from './paddleOcrPostprocess.ts'

/**
 * A usable slice: the crop box to draw together with the oriented extents the
 * recognizer input size is derived from.
 */
export interface LineSliceCrop {
  /** Crop box in working-image pixels, with a rotation for a slanted line. */
  readonly box: RasterCropBox

  /** Extent of the slice along the baseline, in working-image pixels. */
  readonly length: number

  /** Extent of the slice across the baseline, in working-image pixels. */
  readonly thickness: number

  /** Rotation of the baseline in radians. */
  readonly angle: number

  /** Whether the slice covers the whole line, reusing the original box. */
  readonly full: boolean
}

/** Outcome of computing a slice crop from a line box and a fraction pair. */
export type LineSliceComputation =
  | { readonly ok: true; readonly crop: LineSliceCrop }
  | { readonly ok: false; readonly reason: string }

/**
 * Compute the working-image crop box of a slice of a recognized line.
 *
 * The slice is taken along the line's baseline. Without a rotation the line's
 * width and height are its extents and the angle is zero; with a rotation the
 * line's oriented length, thickness and angle are used. The slice's centre is
 * the line centre shifted along the baseline, its length is the fraction of the
 * line length it covers, and its thickness is unchanged. The returned box
 * carries the axis-aligned envelope of that oriented rectangle and the oriented
 * extents themselves, so the raster draws the same un-skewed region the first
 * pass drew. A full `[0, 1]` slice reuses the original box untouched, so a
 * control re-read reproduces the first-pass crop exactly.
 *
 * Args:
 *   box: Detected box of the line, in working-image pixels.
 *   start: Start of the slice, as a fraction of the baseline length.
 *   end: End of the slice, as a fraction of the baseline length.
 *
 * Returns:
 *   The usable slice crop, or the reason the interval cannot be re-read.
 */
export function computeLineSliceCrop(
  box: PaddleOcrBox,
  start: number,
  end: number,
): LineSliceComputation {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { ok: false, reason: 'the slice bounds must be finite numbers' }
  }
  if (start < 0 || end > 1 || start >= end) {
    return { ok: false, reason: 'the slice bounds must satisfy 0 <= start < end <= 1' }
  }

  const rotation = box.rotation
  const angle = rotation ? rotation.angle : 0
  const length = rotation ? rotation.length : box.width
  const thickness = rotation ? rotation.thickness : box.height
  if (
    !Number.isFinite(angle) ||
    !Number.isFinite(length) ||
    length <= 0 ||
    !Number.isFinite(thickness) ||
    thickness <= 0
  ) {
    return { ok: false, reason: 'the line geometry is not usable' }
  }

  if (start === 0 && end === 1) {
    return {
      ok: true,
      crop: {
        box: {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          ...(rotation ? { rotation: { angle, length, thickness } } : {}),
        },
        length,
        thickness,
        angle,
        full: true,
      },
    }
  }

  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const sliceLength = length * (end - start)
  const centerX = box.x + box.width / 2 + ((start + end) / 2 - 0.5) * length * cos
  const centerY = box.y + box.height / 2 + ((start + end) / 2 - 0.5) * length * sin
  const envelopeWidth = Math.abs(sliceLength * cos) + Math.abs(thickness * sin)
  const envelopeHeight = Math.abs(sliceLength * sin) + Math.abs(thickness * cos)

  if (
    !Number.isFinite(sliceLength) ||
    sliceLength <= 0 ||
    !Number.isFinite(centerX) ||
    !Number.isFinite(centerY) ||
    !Number.isFinite(envelopeWidth) ||
    envelopeWidth <= 0 ||
    !Number.isFinite(envelopeHeight) ||
    envelopeHeight <= 0
  ) {
    return { ok: false, reason: 'the slice geometry is degenerate' }
  }

  // The interval bounds are validated to `0 <= start < end <= 1`, so the slice
  // lies inside the line along the baseline by construction; the oriented
  // rectangle keeps the line's thickness and angle, so the thickness is never
  // expanded. The containment check therefore only has to reject a degenerate
  // interval, which the checks above already did.
  const sliceBox: RasterCropBox = {
    x: centerX - envelopeWidth / 2,
    y: centerY - envelopeHeight / 2,
    width: envelopeWidth,
    height: envelopeHeight,
    rotation: { angle, length: sliceLength, thickness },
  }

  return {
    ok: true,
    crop: { box: sliceBox, length: sliceLength, thickness, angle, full: false },
  }
}
