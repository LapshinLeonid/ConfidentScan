/**
 * Technical adaptation of the neutral additional-recognition strategy.
 *
 * A recognition may offer the neutral first-pass lines to an application
 * strategy that asks for a bounded re-read of a few crops of the very same
 * working image (see {@link OCRAdditionalRecognitionStrategy}). This module
 * owns that technical adaptation: it builds the neutral lines the strategy
 * plans against, exposes exactly one bounded crop re-reader backed by the
 * recognizer the engine already holds, and attaches the opaque evidence the
 * strategy returns to the matching first-pass lines.
 *
 * The engine never interprets the evidence and never makes an application
 * decision: it only carries the serializable payload back onto the recognized
 * lines. Keeping the mechanism here lets {@link PaddleOcrEngine} keep only the
 * orchestration of a recognition while the first pass, this bounded additional
 * recognition and the document inspection share the same inference path.
 */

import type { RecognitionCrop, RegionGeometry } from './PipelineDiagnostics.ts'
import type {
  OCRAdditionalCropReader,
  OCRAdditionalCropRequest,
  OCRAdditionalCropResult,
  OCRAdditionalRecognitionResult,
  OCRAdditionalRecognitionStrategy,
  OCRRecognitionAlignmentStep,
  OCRRecognitionLine,
} from './OCRAdditionalRecognition.ts'
import {
  runPaddleOcrRecognizerCrop,
  type BoxRecognitionResult,
  type PaddleOcrInferenceDeps,
} from './paddleOcrInference.ts'
import type { CTCTokenAlignment, PaddleOcrBox } from './paddleOcrPostprocess.ts'
import { computeRecognizerInputSize } from './paddleOcrPreprocess.ts'
import { describeError, type PaddleOcrSession } from './paddleOcrSessionLifecycle.ts'
import type { WorkingImage } from './paddleOcrWorkingImage.ts'

/** Convert a detected box into its region geometry. */
export function toRegionGeometry(box: PaddleOcrBox): RegionGeometry {
  return { x: box.x, y: box.y, width: box.width, height: box.height }
}

/**
 * Build the neutral first-pass lines offered to an additional-recognition
 * strategy.
 *
 * The lines are positionally aligned with the detected boxes and carry the
 * decoded text, its confidence, the CTC alignment, the number of time steps and
 * the block geometry, so a strategy can plan a bounded additional recognition
 * without seeing the engine internals.
 *
 * Args:
 *   boxes: Detected boxes, in reading order.
 *   lines: First-pass recognition results, positionally aligned with `boxes`.
 *
 * Returns:
 *   The neutral first-pass lines, in reading order.
 */
export function buildNeutralRecognitionLines(
  boxes: readonly PaddleOcrBox[],
  lines: readonly BoxRecognitionResult[],
): OCRRecognitionLine[] {
  const neutralLines: OCRRecognitionLine[] = []

  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]
    const line = lines[index]
    if (box === undefined || line === undefined) {
      continue
    }

    neutralLines.push(toNeutralRecognitionLine(box, line, index))
  }

  return neutralLines
}

/**
 * Build the neutral description of one first-pass line.
 *
 * The geometry is expressed in working-image pixels and carries the oriented
 * extents of a slanted line, so a consumer can plan a slice along the baseline
 * without seeing the engine internals.
 *
 * Args:
 *   box: Detected box of the line.
 *   line: First-pass recognition result of the box.
 *   index: Position of the box in reading order.
 *
 * Returns:
 *   The neutral first-pass line.
 */
export function toNeutralRecognitionLine(
  box: PaddleOcrBox,
  line: BoxRecognitionResult,
  index: number,
): OCRRecognitionLine {
  const rotation = box.rotation
  return {
    index,
    text: line.text,
    ...(line.confidence === undefined ? {} : { confidence: line.confidence }),
    alignment: line.alignment.map(toNeutralAlignmentStep),
    timeSteps: line.timeSteps,
    geometry: {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      rotated: rotation !== undefined,
      ...(rotation
        ? {
            rotation: {
              angle: rotation.angle,
              length: rotation.length,
              thickness: rotation.thickness,
            },
          }
        : {}),
    },
  }
}

/** Narrow a decoder alignment step onto the neutral alignment contract. */
export function toNeutralAlignmentStep(step: CTCTokenAlignment): OCRRecognitionAlignmentStep {
  return {
    offset: step.offset,
    length: step.length,
    startStep: step.startStep,
    endStepExclusive: step.endStepExclusive,
    ...(step.confidence === undefined ? {} : { confidence: step.confidence }),
  }
}

/**
 * Offer the neutral first-pass lines to an application strategy and attach its
 * evidence to the matching lines.
 *
 * The engine exposes exactly one technical operation to the strategy: re-read
 * these bounded crops of the current working image. The strategy decides which
 * crops to re-read and interprets their text; the engine only carries the
 * opaque, serializable evidence back onto the recognized lines. The engine
 * never interprets the evidence and never makes an application decision, so an
 * engine without a strategy performs no additional recognition at all.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   strategy: Application-supplied additional-recognition strategy.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   dimensions: Intrinsic dimensions of the original upload.
 *   boxes: Detected boxes, in reading order.
 *   lines: First-pass recognition results, positionally aligned with `boxes`.
 *   crops: Recognition-crop diagnostics to append the re-read crops to.
 *   reportWarning: Best-effort reporter forwarded to the strategy so a
 *     recovered failure still leaves a recognition-stage warning.
 *
 * Returns:
 *   A new list of recognition results with the strategy evidence attached to
 *   the enriched lines.
 */
export async function applyAdditionalRecognition(
  inference: PaddleOcrInferenceDeps,
  strategy: OCRAdditionalRecognitionStrategy,
  session: PaddleOcrSession,
  working: WorkingImage,
  dimensions: { readonly width: number; readonly height: number },
  boxes: readonly PaddleOcrBox[],
  lines: readonly BoxRecognitionResult[],
  crops: RecognitionCrop[],
  reportWarning: (message: string) => void,
): Promise<readonly BoxRecognitionResult[]> {
  const neutralLines = buildNeutralRecognitionLines(boxes, lines)
  const recognizeCrops = createCropReader(inference, session, working, dimensions, crops)
  const results: readonly OCRAdditionalRecognitionResult[] = await strategy.apply({
    lines: neutralLines,
    recognizeCrops,
    reportWarning,
  })

  const updated = [...lines]
  for (const result of results) {
    const line = lines[result.lineIndex]
    if (line === undefined) {
      continue
    }
    updated[result.lineIndex] = { ...line, additionalRecognition: result.evidence }
  }
  return updated
}

/**
 * Create the technical crop re-reader offered to a strategy.
 *
 * The reader re-reads each requested crop of the working image with the
 * recognizer the engine already holds, in request order, and reports the
 * decoded text, its alignment and the crop geometry in the original-image
 * coordinate system. Every re-read crop is appended to the pipeline
 * diagnostic crops so a report can tell the additional runs apart.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   dimensions: Intrinsic dimensions of the original upload.
 *   crops: Recognition-crop diagnostics to append the re-read crops to.
 *
 * Returns:
 *   The crop re-reader.
 */
function createCropReader(
  inference: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  dimensions: { readonly width: number; readonly height: number },
  crops: RecognitionCrop[],
): OCRAdditionalCropReader {
  const ratioX = dimensions.width / working.width
  const ratioY = dimensions.height / working.height

  return async (requests) => {
    const results: OCRAdditionalCropResult[] = []

    for (const request of requests) {
      results.push(
        await readAdditionalCrop(inference, session, working, request, ratioX, ratioY, crops),
      )
    }

    return results
  }
}

/**
 * Re-read one bounded crop of the working image.
 *
 * A failure of the crop is reported with its local reason instead of being
 * thrown, so one unusable crop never fails the whole additional recognition.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   request: Bounded crop to re-read, in working-image pixels.
 *   ratioX: Horizontal working-to-original ratio.
 *   ratioY: Vertical working-to-original ratio.
 *   crops: Recognition-crop diagnostics to append the re-read crop to.
 *
 * Returns:
 *   The decoded crop text and alignment, with bounds in original-image pixels.
 */
async function readAdditionalCrop(
  inference: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  request: OCRAdditionalCropRequest,
  ratioX: number,
  ratioY: number,
  crops: RecognitionCrop[],
): Promise<OCRAdditionalCropResult> {
  const bounds = request.bounds
  const inputSize = computeRecognizerInputSize(bounds.width, bounds.height)
  const box: PaddleOcrBox = { ...bounds, score: 0 }
  const originalBounds = {
    x: bounds.x * ratioX,
    y: bounds.y * ratioY,
    width: bounds.width * ratioX,
    height: bounds.height * ratioY,
  }

  try {
    const result = await runPaddleOcrRecognizerCrop(
      inference,
      session,
      working,
      box,
      inputSize,
      `additional-recognition crop ${inputSize.width}x${inputSize.height} ${request.id}`,
    )

    if (result.input !== null && result.output !== null) {
      crops.push({
        index: crops.length,
        box: toRegionGeometry(box),
        input: result.input,
        output: result.output,
        role: 'additional-recognition',
      })
    }

    const recognized = result.text.trim().length > 0
    return {
      id: request.id,
      bounds: originalBounds,
      inputWidth: inputSize.width,
      inputHeight: inputSize.height,
      text: recognized ? result.text : null,
      alignment: result.alignment.map(toNeutralAlignmentStep),
      recognized,
      reason: recognized ? null : 'the retry crop produced no text',
    }
  } catch (error) {
    return {
      id: request.id,
      bounds: originalBounds,
      inputWidth: inputSize.width,
      inputHeight: inputSize.height,
      text: null,
      alignment: [],
      recognized: false,
      reason: describeError(error),
    }
  }
}
