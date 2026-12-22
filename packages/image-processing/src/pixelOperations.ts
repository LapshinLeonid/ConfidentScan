/**
 * Neutral pixel operations of the preprocessing pipeline.
 *
 * The module owns the per-pixel transformations that turn a decoded RGBA
 * raster into an OCR-friendly one: the grayscale conversion (compositing
 * transparent pixels onto white), the light median filter and the three
 * binarization strategies (Otsu, fixed threshold and adaptive local mean).
 *
 * Every operation works on an RGBA `Uint8ClampedArray` in place and is
 * deliberately independent of any canvas, decoder, OCR engine or application
 * type. The caller owns the buffer and decides when each operation runs, so the
 * pipeline keeps the order, the parameters and the alpha handling of the
 * original implementation.
 */

/**
 * Flatten an RGBA buffer onto a white background and convert it to grayscale,
 * in place.
 *
 * Each pixel is composited over white using its alpha, then replaced by the
 * luminance of the result and made fully opaque. Compositing first is what
 * turns a transparent PNG background into white paper: the transparent pixels
 * (often `RGB 0`, alpha 0) would otherwise grayscale to black and binarize the
 * whole page black.
 *
 * Args:
 *   data: RGBA pixel buffer to convert.
 */
export function toGrayscale(data: Uint8ClampedArray): void {
  for (let index = 0; index < data.length; index += 4) {
    const ratio = (data[index + 3] ?? 255) / 255
    const inverse = 255 * (1 - ratio)
    const red = (data[index] ?? 0) * ratio + inverse
    const green = (data[index + 1] ?? 0) * ratio + inverse
    const blue = (data[index + 2] ?? 0) * ratio + inverse
    const luminance = Math.round(0.299 * red + 0.587 * green + 0.114 * blue)

    data[index] = luminance
    data[index + 1] = luminance
    data[index + 2] = luminance
    data[index + 3] = 255
  }
}

/**
 * Apply a 3x3 median filter to the luminance channel, in place.
 *
 * The filter removes isolated salt-and-pepper noise without shifting edges as
 * much as a mean filter would.
 *
 * Args:
 *   data: RGBA pixel buffer to filter.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 */
export function applyMedianFilter(data: Uint8ClampedArray, width: number, height: number): void {
  const source = new Uint8ClampedArray(width * height)
  for (let pixel = 0; pixel < source.length; pixel += 1) {
    source[pixel] = data[pixel * 4] ?? 0
  }

  const window: number[] = []
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      window.length = 0

      for (let dy = -1; dy <= 1; dy += 1) {
        const neighborY = y + dy
        if (neighborY < 0 || neighborY >= height) {
          continue
        }

        for (let dx = -1; dx <= 1; dx += 1) {
          const neighborX = x + dx
          if (neighborX < 0 || neighborX >= width) {
            continue
          }
          window.push(source[neighborY * width + neighborX] ?? 0)
        }
      }

      window.sort((a, b) => a - b)
      const median = window[(window.length - 1) >> 1] ?? 0
      const index = (y * width + x) * 4

      data[index] = median
      data[index + 1] = median
      data[index + 2] = median
    }
  }
}

/**
 * Compute the Otsu threshold of a grayscale image.
 *
 * The threshold maximizes the between-class variance of the intensity
 * histogram, which separates the foreground from the background even when the
 * illumination is uneven but the two groups are distinct.
 *
 * Args:
 *   data: RGBA pixel buffer whose luminance channel is already grayscale.
 *
 * Returns:
 *   An intensity in the closed range from `0` to `255`.
 */
export function computeOtsuThreshold(data: Uint8ClampedArray): number {
  const histogram = new Array<number>(256).fill(0)
  let pixelCount = 0

  for (let index = 0; index < data.length; index += 4) {
    const value = data[index] ?? 0
    histogram[value] = (histogram[value] ?? 0) + 1
    pixelCount += 1
  }

  if (pixelCount === 0) {
    return 127
  }

  let total = 0
  for (let level = 0; level < 256; level += 1) {
    total += level * (histogram[level] ?? 0)
  }

  let backgroundWeight = 0
  let backgroundSum = 0
  let bestThreshold = 127
  let bestVariance = 0

  for (let level = 0; level < 256; level += 1) {
    backgroundWeight += histogram[level] ?? 0
    if (backgroundWeight === 0) {
      continue
    }

    const foregroundWeight = pixelCount - backgroundWeight
    if (foregroundWeight === 0) {
      break
    }

    backgroundSum += level * (histogram[level] ?? 0)
    const backgroundMean = backgroundSum / backgroundWeight
    const foregroundMean = (total - backgroundSum) / foregroundWeight
    const difference = backgroundMean - foregroundMean
    const variance = backgroundWeight * foregroundWeight * difference * difference

    if (variance > bestVariance) {
      bestVariance = variance
      bestThreshold = level
    }
  }

  return bestThreshold
}

/**
 * Threshold the grayscale image, in place.
 *
 * Args:
 *   data: RGBA pixel buffer whose luminance channel is already grayscale.
 *   threshold: Intensity above which a pixel becomes white.
 */
export function applyThreshold(data: Uint8ClampedArray, threshold: number): void {
  for (let index = 0; index < data.length; index += 4) {
    const value = (data[index] ?? 0) > threshold ? 255 : 0
    data[index] = value
    data[index + 1] = value
    data[index + 2] = value
  }
}

/**
 * Threshold the grayscale image against a local mean, in place.
 *
 * The local mean is computed with a summed-area table so the cost stays linear
 * in the number of pixels regardless of the window size. This handles uneven
 * illumination better than a single global threshold.
 *
 * Args:
 *   data: RGBA pixel buffer whose luminance channel is already grayscale.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   windowSize: Side length of the local window in pixels.
 *   constant: Value subtracted from the local mean.
 */
export function applyAdaptiveThreshold(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  windowSize: number,
  constant: number,
): void {
  const luminance = new Float64Array(width * height)
  for (let pixel = 0; pixel < luminance.length; pixel += 1) {
    luminance[pixel] = data[pixel * 4] ?? 0
  }

  const stride = width + 1
  const integral = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0
    for (let x = 0; x < width; x += 1) {
      rowSum += luminance[y * width + x] ?? 0
      integral[(y + 1) * stride + (x + 1)] = (integral[y * stride + (x + 1)] ?? 0) + rowSum
    }
  }

  const half = Math.max(1, Math.floor(windowSize / 2))
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - half)
      const top = Math.max(0, y - half)
      const right = Math.min(width - 1, x + half)
      const bottom = Math.min(height - 1, y + half)
      const area = (right - left + 1) * (bottom - top + 1)

      const sum =
        (integral[(bottom + 1) * stride + (right + 1)] ?? 0) -
        (integral[top * stride + (right + 1)] ?? 0) -
        (integral[(bottom + 1) * stride + left] ?? 0) +
        (integral[top * stride + left] ?? 0)
      const mean = sum / area
      const value = (luminance[y * width + x] ?? 0) > mean - constant ? 255 : 0
      const index = (y * width + x) * 4

      data[index] = value
      data[index + 1] = value
      data[index + 2] = value
    }
  }
}
