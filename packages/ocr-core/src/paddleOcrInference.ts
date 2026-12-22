/**
 * Technical inference of the PaddleOCR engine.
 *
 * This module owns the two ONNX Runtime inferences: the DB text detector that
 * turns a rasterized page into boxes and the East-Slavic CTC recognizer that
 * decodes one cropped region. The heavy, testable parts — probability-map
 * post-processing, CTC decoding, box ordering and tensor normalization — stay
 * in the dedicated `paddleOcrPreprocess`/`paddleOcrPostprocess` modules; this
 * module only wires them to the ONNX Runtime sessions and the raster, mirroring
 * the structure of the session lifecycle.
 *
 * Keeping the inference here lets {@link PaddleOcrEngine} keep only the
 * orchestration of a recognition (progress, timing, preprocessing, detection,
 * first-pass recognition, mapping and diagnostics) while the first pass, the
 * bounded additional recognition and the document inspection share exactly the
 * same inference path.
 */

import * as ort from 'onnxruntime-web'

import type { TensorStatistics } from './PipelineDiagnostics.ts'
import {
  computeTensorStatistics,
  snapshotRgbaImage,
  type PaddleOcrDiagnosticsSink,
  type PaddleOcrPipelineDiagnosticsSink,
} from './paddleOcrImageDiagnostics.ts'
import {
  argmaxWithConfidence,
  decodeCTCGreedyWithAlignment,
  extractTextBoxesFromProbabilityMap,
  scalePaddleOcrBoxes,
  sortBoxesForReadingOrder,
  type CTCTokenAlignment,
  type PaddleOcrBox,
} from './paddleOcrPostprocess.ts'
import {
  PADDLE_OCR_DETECTOR_NORMALIZE,
  PADDLE_OCR_RECOGNIZER_NORMALIZE,
  computeDetectorInputSize,
  computeRecognizerInputSize,
  normalizeRgbaToNCHW,
  type DetectorInputSizeOptions,
} from './paddleOcrPreprocess.ts'
import { PaddleOcrEngineError, type PaddleOcrSession } from './paddleOcrSessionLifecycle.ts'
import type { PaddleOcrRaster, WorkingImage } from './paddleOcrWorkingImage.ts'

/**
 * First-pass recognizer output exposed to a diagnostic observer.
 *
 * The record carries the raw per-time-step class probabilities produced by the
 * recognizer for one first-pass crop, together with the crop context needed to
 * attribute them to a detected region. It never carries any CTC beam search
 * state; the observer is a low-level, read-only hook and the engine itself does
 * not import or know about any higher-level decoding strategy.
 */
export interface PaddleRecognizerOutputObservation {
  /** Position of the detector box in reading order. */
  readonly detectorIndex: number

  /** Detected region the crop was drawn from. */
  readonly box: Readonly<PaddleOcrBox>

  /** Width of the original upload the recognition ran on. */
  readonly originalWidth: number

  /** Height of the original upload the recognition ran on. */
  readonly originalHeight: number

  /** Width of the working image handed to the recognizer. */
  readonly workingWidth: number

  /** Height of the working image handed to the recognizer. */
  readonly workingHeight: number

  /** Raw recognizer output: one probability per class per time step. */
  readonly probabilities: ArrayLike<number>

  /**
   * RGBA pixels of the crop handed to the recognizer, in the recognizer input
   * size and row-major order.
   *
   * The buffer is owned by the engine and is not copied for the observer; an
   * observer that needs to keep it must copy it itself.
   */
  readonly cropRgba: Uint8ClampedArray

  /** Width of the recognizer input crop, in pixels. */
  readonly cropWidth: number

  /** Height of the recognizer input crop, in pixels. */
  readonly cropHeight: number

  /** Number of time steps the recognizer produced for the crop. */
  readonly timeSteps: number

  /** Number of classes in the recognizer output. */
  readonly classCount: number

  /** Ordered characters of the recognition model. */
  readonly dictionary: readonly string[]

  /** Text the greedy CTC decoder produced for the crop. */
  readonly greedyText: string
}

/**
 * Receives the first-pass recognizer output for every detected box.
 *
 * The callback is synchronous and best-effort: it is invoked with the tensor
 * already computed by the ordinary inference, its exception never changes the
 * recognized text and never fails the recognition, and the tensor is not
 * retained by the engine after the call.
 */
export type PaddleRecognizerOutputObserver = (
  observation: PaddleRecognizerOutputObservation,
) => void

/**
 * First-pass context threaded from the recognition loop to the recognizer crop.
 *
 * The context is only supplied by the first pass; the additional recognition
 * and the warm-up call {@link runPaddleOcrRecognizerCrop} without it, so the
 * optional recognizer-output observer only fires for first-pass crops.
 */
export interface RecognizerCropContext {
  /** Position of the detector box in reading order. */
  readonly detectorIndex: number

  /** Width of the original upload the recognition ran on. */
  readonly originalWidth: number

  /** Height of the original upload the recognition ran on. */
  readonly originalHeight: number
}

/**
 * Result of the detector stage.
 *
 * `boxes` are the detected regions in reading order; `input` and `output` are
 * the statistics of the detector tensors, present only when pipeline
 * diagnostics are enabled.
 */
export interface DetectionResult {
  /** Detected boxes in reading order. */
  readonly boxes: readonly PaddleOcrBox[]

  /** Statistics of the detector input tensor, or `null` when not collected. */
  readonly input: TensorStatistics | null

  /** Statistics of the detector output tensor, or `null` when not collected. */
  readonly output: TensorStatistics | null
}

/**
 * Result of recognizing a single box.
 *
 * `input` and `output` are the statistics of the recognizer tensors, present
 * only when pipeline diagnostics are enabled.
 */
export interface BoxRecognitionResult {
  /** Decoded text. */
  readonly text: string

  /** Confidence of the decoded text, when the recognizer produced one. */
  readonly confidence?: number

  /** CTC alignment of the decoded text, one record per emitted glyph. */
  readonly alignment: readonly CTCTokenAlignment[]

  /** Number of time steps the recognizer produced for the crop. */
  readonly timeSteps: number

  /**
   * Application-defined enrichment attached by an additional-recognition
   * strategy, or absent.
   *
   * The engine treats the payload as opaque and only carries it next to the
   * untouched first-pass result.
   */
  readonly additionalRecognition?: unknown

  /** Statistics of the recognizer input tensor, or `null` when not collected. */
  readonly input: TensorStatistics | null

  /** Statistics of the recognizer output tensor, or `null` when not collected. */
  readonly output: TensorStatistics | null
}

/** Collaborators shared by the detector and the recognizer inference. */
export interface PaddleOcrInferenceDeps {
  /** Provides the page and crop pixels. */
  readonly raster: PaddleOcrRaster

  /** Detector input sizing applied before every detection. */
  readonly detectorInputSizeOptions: DetectorInputSizeOptions

  /** Optional sink receiving image snapshots for every inference. */
  readonly diagnostics?: PaddleOcrDiagnosticsSink

  /** Optional sink receiving tensor statistics for every inference. */
  readonly pipelineDiagnostics?: PaddleOcrPipelineDiagnosticsSink

  /** Optional observer receiving the first-pass recognizer output. */
  readonly recognizerOutputObserver?: PaddleRecognizerOutputObserver

  /**
   * Ordered characters of the recognition model.
   *
   * Read through a callback because the lifecycle can reload the dictionary, so
   * every inference sees the dictionary of the sessions currently in use.
   */
  readonly dictionary: () => readonly string[]
}

/**
 * Detect text boxes on the whole page.
 *
 * Args:
 *   deps: Raster, diagnostics and detector input sizing.
 *   session: Detector session to run.
 *   working: Image and scale to recognize.
 *
 * Returns:
 *   The detected boxes in reading order together with the statistics of the
 *   detector input and output tensors when pipeline diagnostics are enabled.
 */
export async function detectPaddleOcrTextBoxes(
  deps: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
): Promise<DetectionResult> {
  const inputSize = computeDetectorInputSize(
    working.width,
    working.height,
    deps.detectorInputSizeOptions,
  )
  const rgba = await deps.raster.page(working.image, inputSize.width, inputSize.height)

  if (deps.diagnostics) {
    deps.diagnostics(
      await snapshotRgbaImage({
        stage: 'detector-input',
        rgba,
        width: inputSize.width,
        height: inputSize.height,
        scale: working.scale,
        transformations: [`detector input ${inputSize.width}x${inputSize.height}`],
      }),
    )
  }

  const data = normalizeRgbaToNCHW(
    rgba,
    inputSize.width,
    inputSize.height,
    PADDLE_OCR_DETECTOR_NORMALIZE,
  )
  const inputShape = [1, 3, inputSize.height, inputSize.width]
  const input = deps.pipelineDiagnostics ? computeTensorStatistics(data, inputShape) : null
  const tensor = new ort.Tensor('float32', data, inputShape)

  const inputName = session.inputNames[0] ?? 'x'
  const outputs = await session.run({ [inputName]: tensor })
  const outputName = session.outputNames[0] ?? 'sigmoid_0.tmp_0'
  const output = outputs[outputName]
  if (!output) {
    throw new PaddleOcrEngineError(
      'recognition_failed',
      `The detector returned no output named '${outputName}'`,
    )
  }

  const dims = output.dims
  const mapHeight = dims[dims.length - 2] ?? 0
  const mapWidth = dims[dims.length - 1] ?? 0
  const map = output.data
  const outputStatistics = deps.pipelineDiagnostics
    ? computeTensorStatistics(map, output.dims)
    : null

  const boxes = extractTextBoxesFromProbabilityMap(map, mapWidth, mapHeight)
  const scaled = scalePaddleOcrBoxes(boxes, working.width / mapWidth, working.height / mapHeight)
  return { boxes: sortBoxesForReadingOrder(scaled), input, output: outputStatistics }
}

/**
 * Recognize the text inside a single detected box.
 *
 * Args:
 *   deps: Raster, diagnostics and recognizer collaborators.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   box: Region to crop and decode.
 *   context: First-pass crop context, supplied by the recognition loop.
 *
 * Returns:
 *   The decoded text and confidence together with the statistics of the
 *   recognizer input and output tensors when pipeline diagnostics are enabled.
 */
export async function recognizePaddleOcrBox(
  deps: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  box: PaddleOcrBox,
  context?: RecognizerCropContext,
): Promise<BoxRecognitionResult> {
  // A slanted line is recognized from its oriented crop, so the recognizer
  // input is sized from the length and thickness along the baseline rather
  // than from the oversized axis-aligned bounding rectangle.
  const rotation = box.rotation
  const cropWidth = rotation ? rotation.length : box.width
  const cropHeight = rotation ? rotation.thickness : box.height
  const inputSize = computeRecognizerInputSize(cropWidth, cropHeight)
  const label = rotation
    ? `recognizer crop ${inputSize.width}x${inputSize.height} rotated ` +
      `${((rotation.angle * 180) / Math.PI).toFixed(1)}°`
    : `recognizer crop ${inputSize.width}x${inputSize.height}`

  return runPaddleOcrRecognizerCrop(deps, session, working, box, inputSize, label, context)
}

/**
 * Crop one region from the working image and decode it with the recognizer.
 *
 * The crop is drawn by the raster, normalized to the recognizer input layout,
 * fed to the session and decoded with the CTC greedy decoder, keeping the
 * per-glyph alignment. The function is shared by the first pass and the bounded
 * additional recognition so both use exactly the same inference path; `label`
 * names the crop in the diagnostic snapshot.
 *
 * Args:
 *   deps: Raster, diagnostics and recognizer collaborators.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   box: Region to crop and decode.
 *   inputSize: Target recognizer input size.
 *   label: Human-readable crop description for diagnostics.
 *   context: First-pass crop context; when present together with a
 *     recognizer-output observer, the observer receives the raw output.
 *   onInferenceAttempt: Optional technical hook invoked immediately before
 *     the recognizer session is run, so a caller can record that an inference
 *     was actually attempted for this crop. It is never invoked for a crop
 *     whose raster or tensor preparation failed before the model call.
 *
 * Returns:
 *   The decoded text, its alignment and the tensor statistics.
 *
 * Raises:
 *   PaddleOcrEngineError: When the recognizer returns no output.
 */
export async function runPaddleOcrRecognizerCrop(
  deps: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  box: PaddleOcrBox,
  inputSize: { readonly width: number; readonly height: number },
  label: string,
  context?: RecognizerCropContext,
  onInferenceAttempt?: () => void,
): Promise<BoxRecognitionResult> {
  const rgba = await deps.raster.crop(working.image, box, inputSize.width, inputSize.height)

  if (deps.diagnostics) {
    deps.diagnostics(
      await snapshotRgbaImage({
        stage: 'recognizer-input',
        rgba,
        width: inputSize.width,
        height: inputSize.height,
        scale: working.scale,
        transformations: [label],
      }),
    )
  }

  const data = normalizeRgbaToNCHW(
    rgba,
    inputSize.width,
    inputSize.height,
    PADDLE_OCR_RECOGNIZER_NORMALIZE,
  )
  const inputShape = [1, 3, inputSize.height, inputSize.width]
  const input = deps.pipelineDiagnostics ? computeTensorStatistics(data, inputShape) : null
  const tensor = new ort.Tensor('float32', data, inputShape)

  const inputName = session.inputNames[0] ?? 'x'
  onInferenceAttempt?.()
  const outputs = await session.run({ [inputName]: tensor })
  const outputName = session.outputNames[0] ?? 'softmax_0.tmp_0'
  const output = outputs[outputName]
  if (!output) {
    throw new PaddleOcrEngineError(
      'recognition_failed',
      `The recognizer returned no output named '${outputName}'`,
    )
  }

  const dims = output.dims
  const classCount = dims[dims.length - 1] ?? 0
  const timeSteps = dims.length === 3 ? (dims[1] ?? 0) : (dims[0] ?? 0)
  // The exported PaddleOCR recognition model already applies softmax in eval
  // mode, so its output is a probability distribution per time step. Feeding
  // it through softmax again would collapse the confidence toward
  // `1 / classCount`, so the raw probabilities are used as-is.
  const { indices, probabilities } = argmaxWithConfidence(output.data, timeSteps, classCount, false)
  const dictionary = deps.dictionary()
  const decoded = decodeCTCGreedyWithAlignment(indices, dictionary, probabilities)
  const outputStatistics = deps.pipelineDiagnostics
    ? computeTensorStatistics(output.data, output.dims)
    : null

  // The observer is a best-effort, read-only hook on the already computed
  // first-pass tensor: it is only invoked with a first-pass context and its
  // failure must not change the recognized text or fail the recognition.
  if (deps.recognizerOutputObserver && context) {
    try {
      deps.recognizerOutputObserver({
        detectorIndex: context.detectorIndex,
        box,
        originalWidth: context.originalWidth,
        originalHeight: context.originalHeight,
        workingWidth: working.width,
        workingHeight: working.height,
        cropRgba: rgba,
        cropWidth: inputSize.width,
        cropHeight: inputSize.height,
        probabilities: output.data,
        timeSteps,
        classCount,
        dictionary,
        greedyText: decoded.text,
      })
    } catch {
      // Best-effort observation: a failing observer must not affect inference.
    }
  }

  return {
    text: decoded.text,
    ...(decoded.confidence === undefined ? {} : { confidence: decoded.confidence }),
    alignment: decoded.alignment,
    timeSteps,
    input,
    output: outputStatistics,
  }
}
