/**
 * Raster access and working-image preparation for the PaddleOCR engine.
 *
 * A recognition draws the page and the detected crops from a
 * {@link PaddleOcrRaster}, and it recognizes either the original upload or the
 * raster produced by the shared preprocessing stage. That concern is
 * self-contained: it owns the default canvas-backed raster, reads the intrinsic
 * dimensions and encoded bytes of an upload, runs the preprocessing stage and
 * describes the working image, together with the release of the raster on the
 * same ownership boundary as before. Keeping it in this module lets
 * {@link PaddleOcrEngine} keep only the recognition pipeline while the
 * injectable raster and preprocessing contracts stay unchanged.
 *
 * No network access to any external host happens here: the raster is drawn
 * locally and the preprocessing stage runs on the application origin.
 */

import {
  RasterUnavailableError,
  createCanvasRaster,
  type ImagePreprocessOptions,
  type OCRPreprocessingDiagnostics,
  type PreprocessedImage,
  type PreprocessingProfile,
} from '@confidentscan/image-processing'

import type { OCRImageSource } from './OCRImage.ts'
import type { RecognizeOptions } from './OCREngine.ts'
import type { OCRPreprocessingDiagnosticsBuilder } from './OCRPreprocessingDiagnosticsBuilder.ts'
import { snapshotEncodedImage, type PaddleOcrDiagnosticsSink } from './paddleOcrImageDiagnostics.ts'
import type { PaddleOcrBox } from './paddleOcrPostprocess.ts'
import { PaddleOcrEngineError } from './paddleOcrSessionLifecycle.ts'

/**
 * Runs the preprocessing stage of a recognition.
 *
 * Defaults to `preprocessImageForOCR`; the indirection exists so tests can
 * observe and control the exact image handed to the detector without a canvas
 * implementation.
 */
export type PaddleOcrPreprocessImage = (
  blob: Blob,
  options: ImagePreprocessOptions,
  profile?: PreprocessingProfile<unknown>,
) => Promise<PreprocessedImage>

/**
 * Access to the pixels of the page and of the detected crops.
 *
 * Abstracted so the recognition path can be tested without a browser canvas.
 * The default implementation rasterizes through `OffscreenCanvas`/`<canvas>`
 * and is provided by the shared `@confidentscan/image-processing` package; this
 * application contract only narrows the crop box to the detector's
 * {@link PaddleOcrBox}.
 */
export interface PaddleOcrRaster {
  /** Rasterize the whole page scaled to `width x height`. */
  page(
    image: OCRImageSource | ImageBitmap,
    width: number,
    height: number,
  ): Promise<Uint8ClampedArray>

  /**
   * Crop `box` from the page and scale it to `width x height`.
   *
   * When the box carries a rotation, the crop is taken along its baseline and
   * rotated upright, so the recognizer sees an un-skewed line.
   */
  crop(
    image: OCRImageSource | ImageBitmap,
    box: PaddleOcrBox,
    width: number,
    height: number,
  ): Promise<Uint8ClampedArray>

  /** Release any cached raster resources. */
  dispose?(): void
}

/**
 * Image the engine actually rasterizes and recognizes.
 *
 * When preprocessing is enabled and produces a transformed image, `image` is
 * the preprocessed raster and `scale` is the factor between it and the original
 * upload, so the detected boxes can be mapped back to the original coordinate
 * system. When preprocessing is disabled or unavailable, `image` is the
 * original input and `scale` is `1`.
 */
export interface WorkingImage {
  /** Image handed to the detector and the recognizer. */
  readonly image: OCRImageSource | ImageBitmap

  /** Width of the working image in pixels. */
  readonly width: number

  /** Height of the working image in pixels. */
  readonly height: number

  /** Ratio between the working image and the original upload. */
  readonly scale: number

  /** Preprocessing the engine applied to produce the working image. */
  readonly preprocessing: OCRPreprocessingDiagnostics
}

/** Check whether the given recognition input carries an {@link OCRImageSource}. */
function isImageSource(image: OCRImageSource | ImageBitmap): image is OCRImageSource {
  return 'blob' in image
}

/**
 * Create the default canvas-backed raster accessor.
 *
 * The accessor is the shared {@link createCanvasRaster} of the
 * `@confidentscan/image-processing` package. Its neutral "no canvas" error is
 * translated into the engine's typed `unsupported_image` error so callers see
 * the same failure as before the raster operations were extracted.
 */
export function createDefaultRaster(): PaddleOcrRaster {
  const raster = createCanvasRaster()
  const translate = (error: unknown): never => {
    if (error instanceof RasterUnavailableError) {
      throw new PaddleOcrEngineError('unsupported_image', error.message)
    }
    throw error
  }
  return {
    page: (image, width, height) => raster.page(image, width, height).catch(translate),
    crop: (image, box, width, height) => raster.crop(image, box, width, height).catch(translate),
    dispose: () => raster.dispose?.(),
  }
}

/**
 * Release the raster resources.
 *
 * The raster is owned by the engine for the whole recognition, so it is
 * released on exactly the previous boundary: once the recognition has finished,
 * whether it succeeded or failed.
 *
 * Args:
 *   raster: Raster accessor to release.
 */
export function releaseRaster(raster: PaddleOcrRaster): void {
  raster.dispose?.()
}

/** Read the intrinsic dimensions of a recognition input. */
export function readImageDimensions(image: OCRImageSource | ImageBitmap): {
  width: number
  height: number
} {
  return { width: image.width, height: image.height }
}

/**
 * Read the encoded bytes of a recognition input.
 *
 * An `OCRImageSource` exposes its original bytes directly. An `ImageBitmap` is
 * rasterized and re-encoded as PNG so it can pass through the shared
 * preprocessing stage; when no canvas implementation is available the
 * conversion returns `null` and the caller keeps the original bitmap, so
 * preprocessing degrades to a no-op instead of failing the recognition.
 *
 * Args:
 *   image: Recognition input to encode.
 *
 * Returns:
 *   The encoded bytes, or `null` when the input cannot be encoded.
 */
async function toEncodedBlob(image: OCRImageSource | ImageBitmap): Promise<Blob | null> {
  if (isImageSource(image)) {
    return image.blob
  }

  const OffscreenCanvasCtor = globalThis.OffscreenCanvas
  if (typeof OffscreenCanvasCtor === 'function') {
    try {
      const canvas = new OffscreenCanvasCtor(image.width, image.height)
      const context = canvas.getContext('2d')
      if (context) {
        context.drawImage(image, 0, 0)
        return await canvas.convertToBlob({ type: 'image/png' })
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
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    if (!context) {
      return null
    }
    context.drawImage(image, 0, 0)
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  } catch {
    return null
  }
}

/**
 * Resolve the preprocessing options for a single run.
 *
 * Run options take precedence over the engine-wide options: when the run
 * explicitly sets the preprocessing mode it overrides the engine-wide setting,
 * otherwise the engine-wide setting is used unchanged. This lets a caller
 * switch the mode between runs without re-creating the engine.
 *
 * Args:
 *   base: Engine-wide preprocessing options.
 *   options: Optional per-run overrides.
 *
 * Returns:
 *   The preprocessing options to apply to this run.
 */
export function resolvePreprocessOptions(
  base: ImagePreprocessOptions,
  options?: RecognizeOptions,
): ImagePreprocessOptions {
  if (options?.preprocessingEnabled === undefined) {
    return base
  }

  return { ...base, enabled: options.preprocessingEnabled }
}

/** Inputs of {@link prepareWorkingImage}. */
export interface PrepareWorkingImageParams {
  /** Original image to recognize. */
  readonly image: OCRImageSource | ImageBitmap

  /** Intrinsic dimensions of the original image. */
  readonly dimensions: { readonly width: number; readonly height: number }

  /** Preprocessing options already resolved for this run. */
  readonly preprocessOptions: ImagePreprocessOptions

  /** Runs the preprocessing stage. */
  readonly preprocessImage: PaddleOcrPreprocessImage

  /** Describes the applied preprocessing. */
  readonly describePreprocessing: OCRPreprocessingDiagnosticsBuilder

  /** Optional consumer-provided raster profile. */
  readonly preprocessingProfile?: PreprocessingProfile<unknown>

  /** Optional sink receiving the original and preprocessed image snapshots. */
  readonly diagnostics?: PaddleOcrDiagnosticsSink
}

/**
 * Preprocess the recognition input and describe the image to recognize.
 *
 * The original bytes are run through the shared preprocessing stage; when it
 * produces a transformed image the preprocessed raster becomes the working
 * image, otherwise the original input is recognized unchanged. When a
 * diagnostics sink is configured, the original and preprocessed images are
 * captured so two runs can be compared.
 *
 * Args:
 *   params: Original image, its dimensions, the resolved preprocessing options
 *     and the collaborators of the preprocessing stage.
 *
 * Returns:
 *   The image to rasterize for the detector and the recognizer, together with
 *   its working-to-original scale.
 */
export async function prepareWorkingImage(
  params: PrepareWorkingImageParams,
): Promise<WorkingImage> {
  const { image, dimensions, preprocessOptions, preprocessImage, describePreprocessing } = params
  const source = await toEncodedBlob(image)
  if (!source) {
    return {
      image,
      width: dimensions.width,
      height: dimensions.height,
      scale: 1,
      preprocessing: describePreprocessing(null, preprocessOptions, params.preprocessingProfile),
    }
  }

  const preprocessed = await preprocessImage(source, preprocessOptions, params.preprocessingProfile)
  const preprocessing = describePreprocessing(
    preprocessed,
    preprocessOptions,
    params.preprocessingProfile,
  )

  if (params.diagnostics) {
    params.diagnostics(
      await snapshotEncodedImage({
        stage: 'original',
        blob: source,
        width: dimensions.width,
        height: dimensions.height,
        scale: 1,
      }),
    )
    params.diagnostics(
      await snapshotEncodedImage({
        stage: 'preprocessed',
        blob: preprocessed.blob,
        width: Math.max(1, Math.round(dimensions.width * preprocessed.scale)),
        height: Math.max(1, Math.round(dimensions.height * preprocessed.scale)),
        scale: preprocessed.scale,
        transformations: preprocessing.steps,
      }),
    )
  }

  // Preprocessing can transform the pixels without changing the size (for
  // example grayscale or binarization without upscaling). In that case the
  // preprocessed blob must still be recognized; only the ratio stays `1`, so
  // no coordinate remap is needed. Branching on `scale` here would silently
  // discard the transformation.
  if (!preprocessed.preprocessed) {
    return {
      image,
      width: dimensions.width,
      height: dimensions.height,
      scale: 1,
      preprocessing,
    }
  }

  const width = Math.max(1, Math.round(dimensions.width * preprocessed.scale))
  const height = Math.max(1, Math.round(dimensions.height * preprocessed.scale))
  const workingImage: OCRImageSource = {
    id: isImageSource(image) ? image.id : 'paddle-ocr-preprocessed',
    name: isImageSource(image) ? image.name : 'paddle-ocr-preprocessed',
    blob: preprocessed.blob,
    width,
    height,
    mimeType: preprocessed.blob.type || 'image/png',
  }
  return { image: workingImage, width, height, scale: preprocessed.scale, preprocessing }
}

/**
 * Describe the preprocessing stage for the diagnostic report.
 *
 * A warning is recorded when preprocessing was requested but the image was
 * recognized unchanged (the canvas or a decoder was unavailable), so the report
 * tells a correct preprocessing apart from a silent fallback.
 *
 * Args:
 *   preprocessingEnabled: Preprocessing mode the run used.
 *   working: Working image the run recognized.
 *   original: Original recognition input.
 *
 * Returns:
 *   The warnings to attach to the preprocessing stage.
 */
export function preprocessingWarnings(
  preprocessingEnabled: boolean,
  working: WorkingImage,
  original: OCRImageSource | ImageBitmap,
): string[] {
  if (preprocessingEnabled && working.scale === 1 && working.image === original) {
    return ['preprocessing was requested but the image was recognized unchanged']
  }
  return []
}
