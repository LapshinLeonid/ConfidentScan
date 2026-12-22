/**
 * Pre-processing math for the PaddleOCR ONNX prototype.
 *
 * The prototype feeds two tensors to ONNX Runtime Web: the whole page to the
 * detector and every detected crop to the recognizer. Both are `float32`
 * tensors in NCHW layout with the per-channel normalization the PaddleOCR
 * models were trained with. This module owns the sizing rules and the
 * normalization math; the canvas raster and the tensor creation live in
 * {@link PaddleOcrEngine}, so the arithmetic here is pure and testable.
 */

/** Per-channel normalization of an RGB image into a `float32` tensor. */
export interface PaddleOcrNormalizeOptions {
  /** Mean subtracted from each channel, in the `0..1` range, ordered RGB. */
  readonly mean: readonly [number, number, number]

  /** Standard deviation dividing each channel, ordered RGB. */
  readonly std: readonly [number, number, number]
}

/** ImageNet normalization used by the PaddleOCR DB detector. */
export const PADDLE_OCR_DETECTOR_NORMALIZE = {
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
} as const satisfies PaddleOcrNormalizeOptions

/** Symmetric `[-1, 1]` normalization used by the PaddleOCR recognizer. */
export const PADDLE_OCR_RECOGNIZER_NORMALIZE = {
  mean: [0.5, 0.5, 0.5],
  std: [0.5, 0.5, 0.5],
} as const satisfies PaddleOcrNormalizeOptions

/** Options that tune {@link computeDetectorInputSize}. */
export interface DetectorInputSizeOptions {
  /**
   * Preferred multiplicative upscale applied to the raster before the detector
   * inference, bounded by {@link DetectorInputSizeOptions.limitSideLength}.
   *
   * The factor raises the target resolution of the detector input while the
   * longest side is still capped at `limitSideLength`. A factor of `1` keeps
   * the current behaviour, including the downscale of oversized pages. Defaults
   * to `1`.
   */
  readonly upscaleFactor?: number

  /**
   * Longest side of the detector input, in pixels.
   *
   * Pages whose longest side exceeds it are downscaled so that inference stays
   * within a bounded amount of memory. Defaults to `960`, the PaddleOCR
   * default.
   */
  readonly limitSideLength?: number

  /**
   * Multiple that both dimensions of the detector input are rounded up to.
   *
   * The DB detector downsamples the input by a stride of 32, so the input size
   * must be a multiple of 32. Defaults to `32`.
   */
  readonly sizeMultiple?: number
}

/** Default values of {@link DetectorInputSizeOptions}. */
export const DEFAULT_DETECTOR_INPUT_SIZE_OPTIONS = {
  upscaleFactor: 1,
  limitSideLength: 960,
  sizeMultiple: 32,
} as const satisfies Required<DetectorInputSizeOptions>

/** Computed detector input size together with the map-to-image ratios. */
export interface DetectorInputSize {
  /** Width of the detector input in pixels. */
  readonly width: number

  /** Height of the detector input in pixels. */
  readonly height: number

  /** Ratio between the detector input and the source image (horizontal). */
  readonly scaleX: number

  /** Ratio between the detector input and the source image (vertical). */
  readonly scaleY: number
}

/** Options that tune {@link computeRecognizerInputSize}. */
export interface RecognizerInputSizeOptions {
  /**
   * Fixed height of the recognizer input, in pixels.
   *
   * Defaults to `48`, the height the PaddleOCR recognition models expect.
   */
  readonly targetHeight?: number

  /**
   * Optional upper bound of the recognizer input width, in pixels.
   *
   * The recognizer's width axis is dynamic, so by default the width follows the
   * crop aspect ratio without any cap: a long line is never horizontally
   * squeezed, it simply produces a wider `[1, 3, H, W]` tensor. A caller that
   * wants to bound the activation size can pass an explicit cap here, but the
   * production path leaves it unset so proportions are preserved.
   */
  readonly maxWidth?: number
}

/**
 * Default height of the recognizer input, in pixels.
 *
 * This is the fixed height the PaddleOCR recognition models are trained with
 * (`RecResizeImg: image_shape [3, 48, 320]`), including the pinned PP-OCRv5
 * East-Slavic recognizer; only the width is dynamic.
 */
export const DEFAULT_RECOGNIZER_TARGET_HEIGHT = 48

/** Computed recognizer input size together with the box-to-input ratios. */
export interface RecognizerInputSize {
  /** Width of the recognizer input in pixels. */
  readonly width: number

  /** Height of the recognizer input in pixels. */
  readonly height: number

  /** Ratio between the recognizer input and the crop (horizontal). */
  readonly scaleX: number

  /** Ratio between the recognizer input and the crop (vertical). */
  readonly scaleY: number
}

/** Round `value` up to the nearest multiple of `multiple`. */
function roundUpToMultiple(value: number, multiple: number): number {
  return Math.ceil(value / multiple) * multiple
}

/**
 * Compute the size of the detector input for a source image.
 *
 * The raster is scaled by `upscaleFactor` (preserving the aspect ratio) and the
 * longest side is capped at `limitSideLength`, then both dimensions are rounded
 * up to a multiple of `sizeMultiple`, so the DB detector's stride-32
 * downsampling stays exact. With the default `upscaleFactor` of `1` the result
 * matches the previous behaviour, including the downscale of oversized pages.
 *
 * Args:
 *   imageWidth: Width of the source image in pixels.
 *   imageHeight: Height of the source image in pixels.
 *   options: Optional upscale factor, side limit and size multiple.
 *
 * Returns:
 *   The detector input size and the input-to-image ratios.
 *
 * Raises:
 *   RangeError: When the image dimensions are not positive, or when the options
 *     are not finite positive numbers (with `upscaleFactor >= 1`).
 */
export function computeDetectorInputSize(
  imageWidth: number,
  imageHeight: number,
  options: DetectorInputSizeOptions = {},
): DetectorInputSize {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    throw new RangeError(`Image dimensions must be positive, got ${imageWidth}x${imageHeight}`)
  }

  const upscaleFactor = options.upscaleFactor ?? DEFAULT_DETECTOR_INPUT_SIZE_OPTIONS.upscaleFactor
  const limitSideLength =
    options.limitSideLength ?? DEFAULT_DETECTOR_INPUT_SIZE_OPTIONS.limitSideLength
  const sizeMultiple = options.sizeMultiple ?? DEFAULT_DETECTOR_INPUT_SIZE_OPTIONS.sizeMultiple
  if (
    !Number.isFinite(upscaleFactor) ||
    upscaleFactor < 1 ||
    !Number.isFinite(limitSideLength) ||
    limitSideLength <= 0 ||
    !Number.isFinite(sizeMultiple) ||
    sizeMultiple <= 0
  ) {
    throw new RangeError('Detector input options must be positive numbers')
  }

  const longestSide = Math.max(imageWidth, imageHeight)
  const ratio = Math.min(upscaleFactor, limitSideLength / longestSide)

  const width = roundUpToMultiple(imageWidth * ratio, sizeMultiple)
  const height = roundUpToMultiple(imageHeight * ratio, sizeMultiple)

  return { width, height, scaleX: width / imageWidth, scaleY: height / imageHeight }
}

/**
 * Compute the size of the recognizer input for a detected crop.
 *
 * The crop keeps its aspect ratio: the width is derived from the crop's
 * aspect ratio as `imgW = targetHeight * (boxWidth / boxHeight)`, exactly like
 * PaddleOCR's `resize_norm_img`, and is never clamped to a fixed width. The
 * recognizer's ONNX input is `float32[N, 3, 48, W]` with a dynamic width axis,
 * so a long line is fed at its natural width instead of being horizontally
 * squeezed. A single crop needs no padding; when several crops are batched into
 * one tensor, {@link computeRecognizerBatchWidth} picks the common width and
 * {@link padNormalizedNCHWToWidth} pads the shorter crops instead of shrinking
 * the longer ones.
 *
 * Args:
 *   boxWidth: Width of the crop in pixels.
 *   boxHeight: Height of the crop in pixels.
 *   options: Optional target height and an optional explicit width cap.
 *
 * Returns:
 *   The recognizer input size and the input-to-crop ratios.
 *
 * Raises:
 *   RangeError: When the crop dimensions are not positive, or when the options
 *     are not positive numbers.
 */
export function computeRecognizerInputSize(
  boxWidth: number,
  boxHeight: number,
  options: RecognizerInputSizeOptions = {},
): RecognizerInputSize {
  if (
    !Number.isFinite(boxWidth) ||
    !Number.isFinite(boxHeight) ||
    boxWidth <= 0 ||
    boxHeight <= 0
  ) {
    throw new RangeError(`Crop dimensions must be positive, got ${boxWidth}x${boxHeight}`)
  }

  const targetHeight = options.targetHeight ?? DEFAULT_RECOGNIZER_TARGET_HEIGHT
  if (targetHeight <= 0) {
    throw new RangeError('Recognizer input target height must be a positive number')
  }
  if (
    options.maxWidth !== undefined &&
    (!Number.isFinite(options.maxWidth) || options.maxWidth <= 0)
  ) {
    throw new RangeError('Recognizer input width cap must be a positive number when set')
  }

  const aspectRatio = boxWidth / boxHeight
  const naturalWidth = Math.max(1, Math.round(targetHeight * aspectRatio))
  const width =
    options.maxWidth === undefined ? naturalWidth : Math.min(naturalWidth, options.maxWidth)

  return {
    width,
    height: targetHeight,
    scaleX: width / boxWidth,
    scaleY: targetHeight / boxHeight,
  }
}

/**
 * Compute the common recognizer input width for a batch of crops.
 *
 * Batching several lines into one tensor requires a single width, which is the
 * widest line of the batch (`imgW = targetHeight * max_wh_ratio`, the PaddleOCR
 * rule). Shorter lines are padded up to it rather than the longer lines being
 * squeezed down, so no line loses horizontal resolution.
 *
 * Args:
 *   crops: Width and height of every crop in the batch, in pixels.
 *   options: Optional target height and an optional explicit width cap.
 *
 * Returns:
 *   The common input width, in pixels.
 *
 * Raises:
 *   RangeError: When the batch is empty, or when any crop or option is not a
 *     positive number.
 */
export function computeRecognizerBatchWidth(
  crops: readonly { readonly width: number; readonly height: number }[],
  options: RecognizerInputSizeOptions = {},
): number {
  if (crops.length === 0) {
    throw new RangeError('A recognizer batch must contain at least one crop')
  }

  let width = 0
  for (const crop of crops) {
    const size = computeRecognizerInputSize(crop.width, crop.height, options)
    if (size.width > width) {
      width = size.width
    }
  }

  return width
}

/**
 * Pad a normalized NCHW tensor to a wider width with zeros.
 *
 * PaddleOCR pads a resized line to the batch width with zeros *after*
 * normalization, so padding a crop that already went through
 * {@link normalizeRgbaToNCHW} with zeros reproduces the training-time layout.
 * Padding is on the right only, so the text stays left-aligned and the shorter
 * line is not stretched.
 *
 * Args:
 *   data: NCHW tensor buffer of shape `3 * height * width`.
 *   width: Current width of the tensor in pixels.
 *   height: Height of the tensor in pixels.
 *   targetWidth: Width to pad the tensor up to, in pixels.
 *
 * Returns:
 *   A `float32` buffer of length `3 * height * targetWidth` in NCHW order. When
 *   `targetWidth` is not greater than `width`, the input is returned unchanged
 *   as a copy.
 *
 * Raises:
 *   RangeError: When the dimensions are not positive integers, when `data` does
 *     not contain exactly `3 * width * height` values, or when `targetWidth` is
 *     smaller than `width`.
 */
export function padNormalizedNCHWToWidth(
  data: Float32Array,
  width: number,
  height: number,
  targetWidth: number,
): Float32Array {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    !Number.isInteger(targetWidth) ||
    width <= 0 ||
    height <= 0 ||
    targetWidth < width
  ) {
    throw new RangeError(
      `Padding dimensions must be positive integers with targetWidth >= width, got ` +
        `${width}x${height} -> ${targetWidth}`,
    )
  }
  if (data.length !== 3 * width * height) {
    throw new RangeError(
      `Tensor has ${data.length} values, expected ${3 * width * height} (3x${height}x${width})`,
    )
  }
  if (targetWidth === width) {
    return data.slice()
  }

  const padded = new Float32Array(3 * height * targetWidth)
  for (let channel = 0; channel < 3; channel += 1) {
    const sourcePlane = channel * height * width
    const targetPlane = channel * height * targetWidth
    for (let row = 0; row < height; row += 1) {
      padded.set(
        data.subarray(sourcePlane + row * width, sourcePlane + (row + 1) * width),
        targetPlane + row * targetWidth,
      )
    }
  }

  return padded
}

/**
 * Normalize an RGBA raster into a `float32` NCHW tensor buffer.
 *
 * Every pixel is converted to `0..1`, normalized per channel with `mean`/`std`
 * and written into a planar buffer ordered channel-major
 * (`R`, then `G`, then `B`, each `width * height` values), which is the layout
 * ONNX Runtime expects for a `[1, 3, H, W]` tensor.
 *
 * Args:
 *   rgba: Source pixels in row-major RGBA order (`width * height * 4` values).
 *   width: Width of the raster in pixels.
 *   height: Height of the raster in pixels.
 *   options: Per-channel mean and standard deviation.
 *
 * Returns:
 *   A `float32` buffer of length `3 * width * height` in NCHW order.
 *
 * Raises:
 *   RangeError: When the raster does not contain exactly `width * height * 4`
 *     values, or when the dimensions are not positive integers.
 */
export function normalizeRgbaToNCHW(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  options: PaddleOcrNormalizeOptions,
): Float32Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Raster dimensions must be positive integers, got ${width}x${height}`)
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError(
      `Raster has ${rgba.length} values, expected ${width * height * 4} (${width}x${height} RGBA)`,
    )
  }

  const pixelCount = width * height
  const output = new Float32Array(pixelCount * 3)

  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const source = pixel * 4
    for (let channel = 0; channel < 3; channel += 1) {
      const raw = (rgba[source + channel] ?? 0) / 255
      const mean = options.mean[channel] ?? 0
      const std = options.std[channel] ?? 1
      output[channel * pixelCount + pixel] = (raw - mean) / std
    }
  }

  return output
}
