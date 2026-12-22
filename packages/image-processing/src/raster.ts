/**
 * Neutral raster access operations.
 *
 * The module rasterizes an encoded image (or an already decoded `ImageBitmap`)
 * into RGBA pixels through a canvas, both for the whole page and for a cropped
 * region. It is deliberately independent of any OCR engine, document model or
 * application type: it only knows about encoded bytes, intrinsic dimensions and
 * a rectangular region. The caller owns the returned buffers and the decoded
 * bitmap cache; {@link RasterAccessor.dispose} releases the cache.
 */

/** Encoded image bytes and their intrinsic dimensions. */
export interface RasterSource {
  /** Encoded bytes of the image. */
  readonly blob: Blob

  /** Intrinsic width of the image in pixels. */
  readonly width: number

  /** Intrinsic height of the image in pixels. */
  readonly height: number
}

/**
 * Rotation of a crop's text baseline.
 *
 * The fields match the geometry a detector reports for a slanted region: the
 * baseline angle in radians, its length and the thickness across it. The values
 * are expressed in the pixel space of the source raster.
 */
export interface RasterCropRotation {
  /** Rotation of the baseline in radians. */
  readonly angle: number

  /** Length of the region along its baseline, in pixels. */
  readonly length: number

  /** Thickness of the region across its baseline, in pixels. */
  readonly thickness: number
}

/**
 * Rectangular region of a source raster to crop.
 *
 * When {@link RasterCropBox.rotation} is present the crop is taken along the
 * baseline and rotated upright, so a slanted line becomes an upright region.
 */
export interface RasterCropBox {
  /** Left edge of the region, in source pixels. */
  readonly x: number

  /** Top edge of the region, in source pixels. */
  readonly y: number

  /** Width of the region, in source pixels. */
  readonly width: number

  /** Height of the region, in source pixels. */
  readonly height: number

  /** Rotation of the region's baseline, when the region is slanted. */
  readonly rotation?: RasterCropRotation
}

/**
 * Access to the pixels of the page and of the detected crops.
 *
 * Abstracted so a recognition path can be tested without a browser canvas. The
 * default implementation rasterizes through `OffscreenCanvas`/`<canvas>`.
 */
export interface RasterAccessor {
  /** Rasterize the whole page scaled to `width x height`. */
  page(image: RasterSource | ImageBitmap, width: number, height: number): Promise<Uint8ClampedArray>

  /**
   * Crop `box` from the page and scale it to `width x height`.
   *
   * When the box carries a rotation, the crop is taken along its baseline and
   * rotated upright, so the caller sees an un-skewed region.
   */
  crop(
    image: RasterSource | ImageBitmap,
    box: RasterCropBox,
    width: number,
    height: number,
  ): Promise<Uint8ClampedArray>

  /** Release any cached raster resources. */
  dispose?(): void
}

/**
 * Error raised when no canvas implementation is available to rasterize an
 * image.
 *
 * The error is intentionally neutral: a caller that has its own typed error
 * surface can translate it, while a standalone consumer gets a readable
 * message.
 */
export class RasterUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RasterUnavailableError'
  }
}

/** A 2D canvas context able to draw and read back rasterized pixels. */
interface RasterContext {
  readonly context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
}

/**
 * Create a scratch 2D canvas of the given size.
 *
 * An `OffscreenCanvas` is preferred because it works without touching the DOM;
 * when it is unavailable the raster falls back to a regular `<canvas>`.
 *
 * Raises:
 *   RasterUnavailableError: When no 2D canvas implementation is available.
 */
function createRasterContext(width: number, height: number): RasterContext {
  const OffscreenCanvasCtor = globalThis.OffscreenCanvas
  if (typeof OffscreenCanvasCtor === 'function') {
    const canvas = new OffscreenCanvasCtor(width, height)
    const context = canvas.getContext('2d')
    if (context) {
      return { context }
    }
  }

  if (typeof document === 'undefined') {
    throw new RasterUnavailableError(
      'Cannot rasterize the image: no canvas implementation is available',
    )
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new RasterUnavailableError('Cannot rasterize the image: the canvas has no 2D context')
  }
  return { context }
}

/** Check whether the given raster input carries encoded bytes. */
function isRasterSource(image: RasterSource | ImageBitmap): image is RasterSource {
  return 'blob' in image
}

/**
 * Decode a raster input into a drawable canvas source.
 *
 * A {@link RasterSource} is decoded from its original bytes with
 * `createImageBitmap`; an `ImageBitmap` is used as-is.
 */
async function toDrawable(
  image: RasterSource | ImageBitmap,
): Promise<{ drawable: CanvasImageSource; ownedBitmap?: ImageBitmap }> {
  if (isRasterSource(image)) {
    const bitmap = await createImageBitmap(image.blob)
    return { drawable: bitmap, ownedBitmap: bitmap }
  }

  return { drawable: image }
}

/**
 * Create the default canvas-backed raster accessor.
 *
 * The decoded bitmap of the current page is cached between the page raster and
 * the per-box crops, and released by {@link RasterAccessor.dispose}.
 */
export function createCanvasRaster(): RasterAccessor {
  let cached: {
    image: RasterSource | ImageBitmap
    drawable: CanvasImageSource
    ownedBitmap?: ImageBitmap
  } | null = null

  const resolveDrawable = async (image: RasterSource | ImageBitmap): Promise<CanvasImageSource> => {
    if (cached && cached.image === image) {
      return cached.drawable
    }

    cached?.ownedBitmap?.close()
    const source = await toDrawable(image)
    cached = { image, drawable: source.drawable, ownedBitmap: source.ownedBitmap }
    return source.drawable
  }

  return {
    async page(image, width, height) {
      const drawable = await resolveDrawable(image)
      const { context } = createRasterContext(width, height)
      context.drawImage(drawable, 0, 0, width, height)
      return context.getImageData(0, 0, width, height).data
    },
    async crop(image, box, width, height) {
      const drawable = await resolveDrawable(image)
      const { context } = createRasterContext(width, height)
      const rotation = box.rotation
      if (rotation && rotation.length > 0 && rotation.thickness > 0) {
        // Draw the whole page into a canvas that is rotated to the line's
        // baseline and stretched so the oriented crop fills the target exactly,
        // turning a slanted line into an upright one for the recognizer.
        const centerX = box.x + box.width / 2
        const centerY = box.y + box.height / 2
        context.translate(width / 2, height / 2)
        context.scale(width / rotation.length, height / rotation.thickness)
        context.rotate(-rotation.angle)
        context.translate(-centerX, -centerY)
        context.drawImage(drawable, 0, 0)
      } else {
        context.drawImage(drawable, box.x, box.y, box.width, box.height, 0, 0, width, height)
      }
      return context.getImageData(0, 0, width, height).data
    },
    dispose() {
      cached?.ownedBitmap?.close()
      cached = null
    },
  }
}
