import { describe, expect, it } from 'vitest'

import {
  detectBottomInterfaceBand,
  detectBottomInterfaceBandInRaster,
} from '@/infrastructure/ocr/bottomInterfaceBand.ts'

/** Lightness of the light page area used by the synthetic rasters. */
const PAGE = 200

/** Lightness of the dark interface panel used by the synthetic rasters. */
const PANEL = 30

/** Lightness of the white clock strokes and the deskew fill. */
const WHITE = 255

/** Build an RGBA buffer of the given size filled with one lightness. */
function raster(width: number, height: number, fill: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)

  for (let index = 0; index < width * height; index += 1) {
    data[index * 4] = fill
    data[index * 4 + 1] = fill
    data[index * 4 + 2] = fill
    data[index * 4 + 3] = 255
  }

  return data
}

/** Set one pixel of an RGBA buffer to a lightness. */
function setPixel(
  data: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
  value: number,
): void {
  const index = (y * width + x) * 4
  data[index] = value
  data[index + 1] = value
  data[index + 2] = value
  data[index + 3] = 255
}

/**
 * Fill a rectangular region of an RGBA buffer with a lightness.
 *
 * Args:
 *   data: RGBA pixel buffer to edit in place.
 *   width: Raster width in pixels.
 *   xFrom: Left edge of the region, inclusive.
 *   xTo: Right edge of the region, exclusive.
 *   yFrom: Top edge of the region, inclusive.
 *   yTo: Bottom edge of the region, exclusive.
 *   value: Lightness to write.
 */
function fillRect(
  data: Uint8ClampedArray,
  width: number,
  xFrom: number,
  xTo: number,
  yFrom: number,
  yTo: number,
  value: number,
): void {
  for (let y = yFrom; y < yTo; y += 1) {
    for (let x = xFrom; x < xTo; x += 1) {
      setPixel(data, width, x, y, value)
    }
  }
}

/**
 * Paint a dark panel below the boundary `y = intercept + slope * x`.
 *
 * Args:
 *   data: RGBA pixel buffer to edit in place.
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *   intercept: Boundary value at `x = 0`.
 *   slope: Boundary slope.
 *   xFrom: Left edge of the panel, inclusive.
 *   xTo: Right edge of the panel, exclusive.
 *   value: Lightness of the panel.
 */
function paintPanel(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  intercept: number,
  slope: number,
  xFrom: number,
  xTo: number,
  value: number,
): void {
  for (let x = xFrom; x < xTo; x += 1) {
    const top = Math.round(intercept + slope * x)
    for (let y = Math.max(0, top); y < height; y += 1) {
      setPixel(data, width, x, y, value)
    }
  }
}

describe('detectBottomInterfaceBand', () => {
  it('detects a dark panel under a light page', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    paintPanel(data, width, height, 360, 0, 0, width, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('detected')
    expect(detection.band).not.toBeNull()
    expect(detection.band?.rasterWidth).toBe(width)
    expect(detection.band?.rasterHeight).toBe(height)
    expect(detection.band?.xFrom).toBe(0)
    expect(detection.band?.xTo).toBe(width)
    expect(Math.abs((detection.band?.intercept ?? 0) - 360)).toBeLessThanOrEqual(6)
    expect(Math.abs(detection.band?.slope ?? 1)).toBeLessThan(0.005)
    expect(detection.band?.upperMedian).toBeGreaterThanOrEqual(140)
    expect(detection.band?.lowerMedian).toBeLessThanOrEqual(75)
    expect(detection.band?.sampleCount).toBeGreaterThanOrEqual(8)
    expect(detection.band?.maxResidual).toBeLessThanOrEqual(0.008 * height)
  })

  it('keeps the white clock strokes inside the panel from breaking the fit', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    paintPanel(data, width, height, 360, 0, 0, width, PANEL)
    // Two short white strokes that stand for the clock hands on the panel.
    fillRect(data, width, 300, 302, 366, 378, WHITE)
    fillRect(data, width, 302, 310, 372, 373, WHITE)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('detected')
    expect(detection.band).not.toBeNull()
  })

  it('fits a slanted boundary', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    paintPanel(data, width, height, 356, 0.04, 0, width, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('detected')
    expect(detection.band?.slope).toBeCloseTo(0.04, 2)
    expect(detection.band?.maxResidual).toBeLessThanOrEqual(0.008 * height)
  })

  it('detects a panel that covers only the right part of the raster', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    paintPanel(data, width, height, 360, 0, 200, width, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('detected')
    expect(detection.band?.xFrom).toBeGreaterThanOrEqual(180)
    expect(detection.band?.xTo).toBe(width)
  })

  it('does not treat the white deskew fill as the panel', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    // A dark panel on the left and a white deskew fill in the bottom-right
    // corner; the dark area does not reach the right edge.
    paintPanel(data, width, height, 360, 0, 0, 240, PANEL)
    fillRect(data, width, 240, width, 360, height, WHITE)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('not-detected')
  })

  it('does not detect a clean page that only carries a clock', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    fillRect(data, width, 300, 360, 360, 384, PANEL)
    fillRect(data, width, 300, 304, 362, 382, WHITE)
    fillRect(data, width, 300, 360, 370, 374, WHITE)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('not-detected')
  })

  it('does not detect a uniformly dark photo', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('not-detected')
  })

  it('does not detect a thin dark underline', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    fillRect(data, width, 0, width, 360, 364, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('not-detected')
  })

  it('does not detect a small dark graph', () => {
    const width = 400
    const height = 400
    const data = raster(width, height, PAGE)
    paintPanel(data, width, height, 360, 0, 100, 160, PANEL)

    const detection = detectBottomInterfaceBand(data, width, height)

    expect(detection.status).toBe('not-detected')
  })

  it('scales the detected proportions with the raster size', () => {
    const small = raster(200, 200, PAGE)
    paintPanel(small, 200, 200, 180, 0, 0, 200, PANEL)
    const large = raster(400, 400, PAGE)
    paintPanel(large, 400, 400, 360, 0, 0, 400, PANEL)

    const smallDetection = detectBottomInterfaceBand(small, 200, 200)
    const largeDetection = detectBottomInterfaceBand(large, 400, 400)

    expect(smallDetection.status).toBe('detected')
    expect(largeDetection.status).toBe('detected')
    expect((smallDetection.band?.intercept ?? 0) / 200).toBeCloseTo(
      (largeDetection.band?.intercept ?? 0) / 400,
      1,
    )
    expect((smallDetection.band?.xTo ?? 0) / 200).toBeCloseTo(
      (largeDetection.band?.xTo ?? 0) / 400,
      2,
    )
  })

  it('rejects an invalid raster buffer', () => {
    expect(detectBottomInterfaceBand(new Uint8ClampedArray(4), 100, 100).status).toBe('unavailable')
    expect(detectBottomInterfaceBand(new Uint8ClampedArray(0), 0, 0).status).toBe('unavailable')
    expect(detectBottomInterfaceBand(new Uint8ClampedArray(4), Number.NaN, 1).status).toBe(
      'unavailable',
    )
  })

  it('reports a raster too small for the detection', () => {
    const data = raster(4, 4, PAGE)

    const detection = detectBottomInterfaceBand(data, 4, 4)

    expect(detection.status).toBe('not-detected')
  })
})

describe('bottom interface band in a photographed window', () => {
  it('fits in a local window and converts the fit back to global coordinates', () => {
    for (const [x, y, slope] of [
      [90, 150, 0.025],
      [160, 80, -0.025],
      [50, 240, 0],
    ] as const) {
      const width = 900
      const height = 1000
      const data = raster(width, height, 12)
      const screenWidth = 620
      const pageHeight = 500
      for (let dx = 0; dx < screenWidth; dx += 1) {
        const boundary = Math.round(y + pageHeight + slope * (dx - screenWidth / 2))
        fillRect(data, width, x + dx, x + dx + 1, y, boundary, PAGE)
        fillRect(data, width, x + dx, x + dx + 1, boundary, boundary + 18, PANEL)
      }
      const result = detectBottomInterfaceBandInRaster(data, width, height)
      expect(result.status).toBe('detected')
      expect(result.band?.window?.x).toBe(x)
      expect(result.band?.rasterWidth).toBe(width)
      expect(result.band?.rasterHeight).toBe(height)
      expect(result.band?.xTo).toBe(x + screenWidth)
      expect(result.band!.xFrom).toBeGreaterThanOrEqual(x)
      expect(result.band!.intercept + result.band!.slope * (x + screenWidth / 2)).toBeCloseTo(
        y + pageHeight,
        -1,
      )
      expect(result.band!.slope).toBeCloseTo(slope, 2)
    }
  })

  it('rejects a full light page, a dark graph surrounded by a light page, and competing windows', () => {
    const width = 800
    const height = 1000
    const page = raster(width, height, PAGE)
    expect(detectBottomInterfaceBandInRaster(page, width, height).status).toBe('not-detected')
    fillRect(page, width, 100, 700, 400, 500, PANEL)
    expect(detectBottomInterfaceBandInRaster(page, width, height).status).toBe('not-detected')
    const split = raster(width, height, 10)
    fillRect(split, width, 80, 720, 80, 360, PAGE)
    fillRect(split, width, 80, 720, 500, 780, PAGE)
    expect(detectBottomInterfaceBandInRaster(split, width, height).status).toBe('not-detected')
    expect(detectBottomInterfaceBandInRaster(raster(width, height, 10), width, height).status).toBe(
      'not-detected',
    )
  })
})
