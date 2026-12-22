/**
 * Canvas raster adaptation for the preprocessing pipeline.
 *
 * The module isolates the browser-specific plumbing that the pipeline needs to
 * turn encoded bytes into a drawable raster and back: decoding a blob through
 * `createImageBitmap` (ignoring the EXIF orientation so the raster stays in the
 * raw pixel space of the file) and allocating a drawable target backed by an
 * `OffscreenCanvas`, falling back to a regular `<canvas>`.
 *
 * The contracts here are deliberately narrower than {@link RasterAccessor} in
 * `raster.ts`: the pipeline needs to draw the decoded source, read the pixels
 * back and re-encode the canvas, whereas the raster accessor exposes whole-page
 * and crop pixel reads. Because the contracts do not fully coincide they are
 * kept separate instead of being merged.
 */

/** Minimal 2D context surface shared by `OffscreenCanvas` and `<canvas>`. */
export interface RasterContext {
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData
  putImageData(data: ImageData, dx: number, dy: number): void
}

/** A canvas ready to be drawn on and re-encoded. */
export interface RasterTarget {
  /** 2D context of the canvas. */
  readonly context: RasterContext

  /**
   * The canvas itself, accepted by `drawImage`.
   *
   * Exposed so a canonically straightened raster can be drawn into the
   * engine-sized raster without serializing it to a PNG and decoding it again.
   */
  readonly drawable: CanvasImageSource

  /** Encode the current canvas content as a PNG blob. */
  toBlob(): Promise<Blob>
}

/** A decoded image together with its intrinsic size. */
export interface DecodedSource {
  /** Intrinsic width of the decoded image in pixels. */
  readonly width: number

  /** Intrinsic height of the decoded image in pixels. */
  readonly height: number

  /** Value accepted by `CanvasRenderingContext2D.drawImage`. */
  readonly image: CanvasImageSource

  /** Release the underlying decoded pixels, when supported. */
  close?(): void
}

/**
 * Decode an encoded image into a drawable source.
 *
 * Args:
 *   blob: Encoded image bytes.
 *
 * Returns:
 *   The decoded image and its size, or `null` when no decoder is available or
 *   the bytes cannot be decoded.
 */
export async function decodeSource(blob: Blob): Promise<DecodedSource | null> {
  const createBitmap = globalThis.createImageBitmap
  if (typeof createBitmap !== 'function') {
    return null
  }

  // The rest of the pipeline reads the raw dimensions from the file header
  // (`readImageHeader`) and does not apply EXIF orientation, so the raster must
  // ignore it as well. Otherwise a rotated JPEG would be decoded with swapped
  // dimensions and the block coordinates would no longer match the original
  // image. Some environments reject the options argument instead of ignoring
  // it, so decoding without it is retried before giving up.
  const bitmap = await decodeBitmap(createBitmap, blob)
  if (!bitmap) {
    return null
  }

  return {
    width: bitmap.width,
    height: bitmap.height,
    image: bitmap,
    close: () => bitmap.close(),
  }
}

/**
 * Decode a blob, preferring to ignore the EXIF orientation.
 *
 * Args:
 *   createBitmap: `createImageBitmap` implementation to use.
 *   blob: Encoded image bytes.
 *
 * Returns:
 *   The decoded bitmap, or `null` when it cannot be decoded.
 */
async function decodeBitmap(
  createBitmap: typeof globalThis.createImageBitmap,
  blob: Blob,
): Promise<ImageBitmap | null> {
  try {
    return await createBitmap(blob, { imageOrientation: 'none' })
  } catch {
    // The options argument may be unsupported; retry without it. A malformed
    // image also ends up here and is handled by falling back to the original
    // blob.
    try {
      return await createBitmap(blob)
    } catch {
      return null
    }
  }
}

/**
 * Create a canvas to draw the preprocessed raster on.
 *
 * An `OffscreenCanvas` is preferred because it works in a worker without a DOM.
 * When it is unavailable, or does not provide a 2D context, a regular
 * `<canvas>` is used instead.
 *
 * Args:
 *   width: Canvas width in pixels.
 *   height: Canvas height in pixels.
 *
 * Returns:
 *   A drawable canvas, or `null` when no canvas implementation is available.
 */
export function createRasterTarget(width: number, height: number): RasterTarget | null {
  const OffscreenCanvasCtor = globalThis.OffscreenCanvas
  if (typeof OffscreenCanvasCtor === 'function') {
    try {
      const canvas = new OffscreenCanvasCtor(width, height)
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (context) {
        return {
          context,
          drawable: canvas,
          toBlob: () => canvas.convertToBlob({ type: 'image/png' }),
        }
      }
    } catch {
      // Fall through to the DOM canvas below.
    }
  }

  if (typeof document === 'undefined') {
    return null
  }

  try {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) {
      return null
    }

    return {
      context,
      drawable: canvas,
      toBlob: () =>
        new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (value) => (value ? resolve(value) : reject(new Error('Failed to encode the image'))),
            'image/png',
          )
        }),
    }
  } catch {
    return null
  }
}
