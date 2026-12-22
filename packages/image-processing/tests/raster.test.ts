import { afterEach, describe, expect, it } from 'vitest'

import { RasterUnavailableError, createCanvasRaster, type RasterSource } from '../src/index.ts'
import { installCanvasEnvironment, type FakeCanvasEnvironment } from './canvasEnvironment.ts'

let environment: FakeCanvasEnvironment | undefined

afterEach(() => {
  environment?.restore()
  environment = undefined
})

const source = (width = 8, height = 6): RasterSource => ({
  blob: new Blob(['bytes'], { type: 'image/png' }),
  width,
  height,
})

describe('createCanvasRaster', () => {
  it('rasterizes the whole page into an RGBA buffer of the requested size', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })
    const raster = createCanvasRaster()

    const pixels = await raster.page(source(), 4, 3)

    expect(pixels).toBeInstanceOf(Uint8ClampedArray)
    // RGBA: four bytes per pixel, row-major.
    expect(pixels.length).toBe(4 * 3 * 4)
    expect(environment.draws).toEqual([{ source: 'bitmap', args: [0, 0, 4, 3] }])
    raster.dispose?.()
  })

  it('crops an axis-aligned box with the source rectangle and target size', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 20, sourceHeight: 10 })
    const raster = createCanvasRaster()

    await raster.crop(source(20, 10), { x: 2, y: 1, width: 5, height: 4 }, 10, 8)

    expect(environment.draws).toEqual([{ source: 'bitmap', args: [2, 1, 5, 4, 0, 0, 10, 8] }])
    raster.dispose?.()
  })

  it('draws the whole page for a rotated box so the baseline becomes upright', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 20, sourceHeight: 10 })
    const raster = createCanvasRaster()

    await raster.crop(
      source(20, 10),
      { x: 2, y: 1, width: 5, height: 4, rotation: { angle: 0.3, length: 7, thickness: 3 } },
      14,
      6,
    )

    // A rotated crop draws the full page (no source rectangle) and stretches it.
    expect(environment.draws).toEqual([{ source: 'bitmap', args: [0, 0] }])
    raster.dispose?.()
  })

  it('reuses the decoded bitmap across page and crop calls', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })
    const raster = createCanvasRaster()
    const image = source()

    await raster.page(image, 4, 3)
    await raster.crop(image, { x: 0, y: 0, width: 2, height: 2 }, 2, 2)
    raster.dispose?.()

    // The bitmap is decoded once and released on dispose.
    expect(environment.closedBitmaps()).toBe(1)
  })

  it('throws a neutral RasterUnavailableError when no canvas is available', async () => {
    environment = installCanvasEnvironment({ available: false })
    const raster = createCanvasRaster()

    await expect(raster.page(source(), 4, 3)).rejects.toBeInstanceOf(RasterUnavailableError)
  })
})
