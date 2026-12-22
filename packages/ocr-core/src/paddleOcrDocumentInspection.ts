/**
 * Technical adaptation of the neutral document inspector.
 *
 * A consumer may observe the finished recognized document and ask the engine
 * to re-read a bounded slice of one of its existing lines along the baseline
 * (see {@link OCRRecognizedDocumentInspector}). This module owns that
 * adaptation: it binds every surviving document block to its first-pass line,
 * exposes exactly one bounded line-slice reader backed by the recognizer the
 * engine already holds, and forms the local refusals a stale, malformed,
 * unknown, duplicated, out-of-budget or degenerate request produces.
 *
 * The inspection is strictly diagnostic and best-effort: the inspector never
 * replaces the recognized text, its exception never changes the document and
 * the slice reader is invalidated as soon as the inspector returns or throws.
 * Keeping the mechanism here lets {@link PaddleOcrEngine} keep only the
 * orchestration of a recognition while the first pass, the additional
 * recognition and this inspection share the same inference path.
 */

import type { OCRDocument } from './OCRDocument.ts'
import type {
  OCRDocumentBlockBinding,
  OCRLineSliceReader,
  OCRLineSliceRequest,
  OCRLineSliceResult,
  OCRLineSliceRotation,
  OCRRecognizedDocumentInspector,
} from './OCRDocumentInspection.ts'
import type { RecognitionCrop } from './PipelineDiagnostics.ts'
import {
  toNeutralAlignmentStep,
  toNeutralRecognitionLine,
  toRegionGeometry,
} from './paddleOcrAdditionalRecognition.ts'
import {
  runPaddleOcrRecognizerCrop,
  type BoxRecognitionResult,
  type PaddleOcrInferenceDeps,
} from './paddleOcrInference.ts'
import { computeLineSliceCrop, type LineSliceCrop } from './paddleOcrLineSlice.ts'
import type { PaddleOcrBox, PaddleOcrTextLine } from './paddleOcrPostprocess.ts'
import { computeRecognizerInputSize } from './paddleOcrPreprocess.ts'
import type { PaddleOcrSession } from './paddleOcrSessionLifecycle.ts'
import type { WorkingImage } from './paddleOcrWorkingImage.ts'

/**
 * Maximum number of additional recognizer inferences a document inspector may
 * spend per recognition.
 *
 * The budget is cumulative across every {@link
 * OCRRecognizedDocumentInspector} slice request of one document, so an inspector
 * can compare a few fragments of a line with the first pass but can never turn
 * the read-only observation into an unbounded second recognition. A request
 * beyond the budget is refused without spending an inference; the bounded
 * prefix retry keeps its own, separate budget.
 */
export const MAX_DOCUMENT_INSPECTION_INFERENCES = 3

/**
 * Bind every surviving document block to its first-pass line.
 *
 * The block identifiers are assigned after the noise filter, so `block-N` is
 * not the detector index of the line. The surviving working lines are, however,
 * positionally aligned with the document blocks, and each working line keeps a
 * reference to the very box it was built from; the identity of that box gives
 * the provable one-to-one link back to the detector index and the first-pass
 * result. A block whose line cannot be linked is skipped, so an unknown binding
 * is never invented.
 *
 * Args:
 *   document: Finished recognized document.
 *   boxes: Detected boxes, in reading order.
 *   lines: First-pass recognition results, positionally aligned with `boxes`.
 *   workingLines: Surviving working-image lines, in document order.
 *
 * Returns:
 *   The block bindings together with the working-image box of every bound
 *   block, keyed by block id.
 */
export function buildDocumentBlockBindings(
  document: OCRDocument,
  boxes: readonly PaddleOcrBox[],
  lines: readonly BoxRecognitionResult[],
  workingLines: readonly PaddleOcrTextLine[],
): { bindings: OCRDocumentBlockBinding[]; boxByBlockId: Map<string, PaddleOcrBox> } {
  const indexByBox = new Map<PaddleOcrBox, number>()
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]
    if (box !== undefined) {
      indexByBox.set(box, index)
    }
  }

  const bindings: OCRDocumentBlockBinding[] = []
  const boxByBlockId = new Map<string, PaddleOcrBox>()

  for (let index = 0; index < document.blocks.length; index += 1) {
    const block = document.blocks[index]
    const workingLine = workingLines[index]
    if (block === undefined || workingLine === undefined) {
      continue
    }

    const boxIndex = indexByBox.get(workingLine.box)
    if (boxIndex === undefined) {
      continue
    }
    const box = boxes[boxIndex]
    const line = lines[boxIndex]
    if (box === undefined || line === undefined) {
      continue
    }

    bindings.push({ blockId: block.id, line: toNeutralRecognitionLine(box, line, boxIndex) })
    boxByBlockId.set(block.id, box)
  }

  return { bindings, boxByBlockId }
}

/**
 * Build a refused slice result.
 *
 * A refusal never carries text or geometry: it is a safe, local answer that
 * lets an inspector tell an unusable request apart from a real slice without
 * the engine spending an inference.
 *
 * Args:
 *   id: Identifier of the refused request, when known.
 *   blockId: Block of the refused request, when known.
 *   reason: Human-readable reason, free of any recognized text.
 *
 * Returns:
 *   The refused slice result.
 */
function refusedLineSlice(id: string, blockId: string, reason: string): OCRLineSliceResult {
  return {
    id,
    blockId,
    coordinateSpace: 'original-image',
    bounds: null,
    inputWidth: 0,
    inputHeight: 0,
    text: null,
    alignment: [],
    rotation: null,
    recognized: false,
    refused: true,
    inferenceAttempted: false,
    reason,
  }
}

/**
 * Check whether a runtime value is a well-formed line-slice request.
 *
 * The reader is offered to consumer code, so a request that crossed an untyped
 * boundary is validated before its fields are read, and a malformed request is
 * refused instead of throwing.
 *
 * Args:
 *   value: Candidate request.
 *
 * Returns:
 *   Whether the value carries a string `id`/`blockId` and numeric bounds.
 */
function isLineSliceRequest(value: unknown): value is OCRLineSliceRequest {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.blockId === 'string' &&
    typeof candidate.start === 'number' &&
    typeof candidate.end === 'number'
  )
}

/**
 * Offer the finished document to a consumer inspector and re-read the bounded
 * line slices it asks for.
 *
 * The inspection is best-effort: an unexpected failure of the inspector must
 * never fail the whole document, so it is recorded as a stage warning and the
 * document is kept. The slice reader is invalidated as soon as the inspector
 * returns or throws, so it can never be used after the working raster is
 * closed.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   inspector: Consumer-supplied document inspector.
 *   document: Finished recognized document.
 *   boxes: Detected boxes, in reading order.
 *   lines: First-pass recognition results, positionally aligned with `boxes`.
 *   workingLines: Surviving working-image lines, in document order.
 *   working: Image and scale the recognition ran on.
 *   dimensions: Intrinsic dimensions of the original upload.
 *   session: Recognizer session to run.
 *   crops: Recognition-crop diagnostics to append the re-read slices to.
 *   warnings: Recognition-stage warnings to append to.
 */
export async function inspectDocument(
  inference: PaddleOcrInferenceDeps,
  inspector: OCRRecognizedDocumentInspector,
  document: OCRDocument,
  boxes: readonly PaddleOcrBox[],
  lines: readonly BoxRecognitionResult[],
  workingLines: readonly PaddleOcrTextLine[],
  working: WorkingImage,
  dimensions: { readonly width: number; readonly height: number },
  session: PaddleOcrSession,
  crops: RecognitionCrop[],
  warnings: string[],
): Promise<void> {
  const { bindings, boxByBlockId } = buildDocumentBlockBindings(
    document,
    boxes,
    lines,
    workingLines,
  )
  const reader = createLineSliceReader(
    inference,
    session,
    working,
    dimensions,
    boxByBlockId,
    crops,
    (message) => warnings.push(message),
  )

  try {
    await inspector({
      document,
      blocks: bindings,
      recognizeLineSlices: reader.recognizeLineSlices,
      reportWarning: (message) => warnings.push(message),
    })
  } catch {
    // The inspector's own failure is recorded with a fixed message: the raw
    // exception of a consumer observer must never leak into the report.
    warnings.push('Document inspection failed')
  } finally {
    reader.invalidate()
  }
}

/**
 * Create the bounded line-slice re-reader offered to an inspector.
 *
 * The reader re-reads slices of the existing lines with the recognizer the
 * engine already holds, in request order, and reports the decoded text, its
 * alignment and the slice geometry in the original-image coordinate system.
 * Every executed slice is appended to the pipeline diagnostic crops with the
 * additional-recognition role and its request identifier. The budget is
 * cumulative per document, all slices must target one block, and a request
 * that is stale, malformed, unknown, duplicated, out of budget or degenerate
 * is refused without spending an inference.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   dimensions: Intrinsic dimensions of the original upload.
 *   boxByBlockId: Working-image box of every surviving block, by block id.
 *   crops: Recognition-crop diagnostics to append the re-read slices to.
 *   reportWarning: Best-effort reporter of a technical warning.
 *
 * Returns:
 *   The slice reader and the invalidation hook called once the inspector is
 *   done.
 */
function createLineSliceReader(
  inference: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  dimensions: { readonly width: number; readonly height: number },
  boxByBlockId: ReadonlyMap<string, PaddleOcrBox>,
  crops: RecognitionCrop[],
  reportWarning: (message: string) => void,
): { recognizeLineSlices: OCRLineSliceReader; invalidate: () => void } {
  const ratioX = dimensions.width / working.width
  const ratioY = dimensions.height / working.height
  const rotationScale = Math.sqrt(ratioX * ratioY)
  const usedIds = new Set<string>()
  let selectedBlockId: string | null = null
  let remaining = MAX_DOCUMENT_INSPECTION_INFERENCES
  let stale = false

  const readOne = async (raw: unknown): Promise<OCRLineSliceResult> => {
    if (stale) {
      return refusedLineSlice('', '', 'the line-slice reader is no longer valid')
    }
    if (!isLineSliceRequest(raw)) {
      return refusedLineSlice('', '', 'the slice request is malformed')
    }

    const request = raw
    const box = boxByBlockId.get(request.blockId)
    if (!box) {
      return refusedLineSlice(request.id, request.blockId, 'the block is not a surviving block')
    }
    if (usedIds.has(request.id)) {
      return refusedLineSlice(request.id, request.blockId, 'the request id is already used')
    }
    if (selectedBlockId !== null && request.blockId !== selectedBlockId) {
      return refusedLineSlice(
        request.id,
        request.blockId,
        'the slice does not target the selected block',
      )
    }
    if (remaining <= 0) {
      return refusedLineSlice(
        request.id,
        request.blockId,
        'the additional recognition budget is exhausted',
      )
    }

    const computation = computeLineSliceCrop(box, request.start, request.end)
    if (!computation.ok) {
      return refusedLineSlice(request.id, request.blockId, computation.reason)
    }

    remaining -= 1
    usedIds.add(request.id)
    if (selectedBlockId === null) {
      selectedBlockId = request.blockId
    }

    return readLineSlice(
      inference,
      session,
      working,
      request,
      computation.crop,
      ratioX,
      ratioY,
      rotationScale,
      crops,
      reportWarning,
    )
  }

  return {
    recognizeLineSlices: async (requests) => {
      const results: OCRLineSliceResult[] = []
      for (const request of requests) {
        results.push(await readOne(request))
      }
      return results
    },
    invalidate: () => {
      stale = true
    },
  }
}

/**
 * Re-read one computed slice of the working image with the recognizer.
 *
 * A failure of the slice is reported with its local reason instead of being
 * thrown, so one unusable slice never fails the whole inspection.
 *
 * Args:
 *   inference: Collaborators shared by the detector and the recognizer.
 *   session: Recognizer session to run.
 *   working: Image and scale to recognize.
 *   request: Slice request being served.
 *   crop: Computed working-image slice crop.
 *   ratioX: Horizontal working-to-original ratio.
 *   ratioY: Vertical working-to-original ratio.
 *   rotationScale: Working-to-original scale of the oriented extents.
 *   crops: Recognition-crop diagnostics to append the re-read slice to.
 *   reportWarning: Best-effort reporter of a technical warning.
 *
 * Returns:
 *   The decoded slice text and alignment, with bounds in original-image pixels.
 */
async function readLineSlice(
  inference: PaddleOcrInferenceDeps,
  session: PaddleOcrSession,
  working: WorkingImage,
  request: OCRLineSliceRequest,
  crop: LineSliceCrop,
  ratioX: number,
  ratioY: number,
  rotationScale: number,
  crops: RecognitionCrop[],
  reportWarning: (message: string) => void,
): Promise<OCRLineSliceResult> {
  const inputSize = computeRecognizerInputSize(crop.length, crop.thickness)
  const box: PaddleOcrBox = { ...crop.box, score: 0 }
  const bounds = {
    x: crop.box.x * ratioX,
    y: crop.box.y * ratioY,
    width: crop.box.width * ratioX,
    height: crop.box.height * ratioY,
  }
  const rotation: OCRLineSliceRotation = {
    angle: crop.angle,
    length: crop.length * rotationScale,
    thickness: crop.thickness * rotationScale,
  }
  // Set immediately before the recognizer session runs, so it tells a real
  // inference apart from a preparation failure that never reached the model.
  let inferenceAttempted = false

  try {
    const result = await runPaddleOcrRecognizerCrop(
      inference,
      session,
      working,
      box,
      inputSize,
      `document-inspection crop ${inputSize.width}x${inputSize.height} ${request.id}`,
      undefined,
      () => {
        inferenceAttempted = true
      },
    )

    if (result.input !== null && result.output !== null) {
      crops.push({
        index: crops.length,
        box: toRegionGeometry(box),
        input: result.input,
        output: result.output,
        role: 'additional-recognition',
        label: request.id,
      })
    }

    const recognized = result.text.trim().length > 0
    return {
      id: request.id,
      blockId: request.blockId,
      coordinateSpace: 'original-image',
      bounds,
      inputWidth: inputSize.width,
      inputHeight: inputSize.height,
      text: recognized ? result.text : null,
      alignment: result.alignment.map(toNeutralAlignmentStep),
      rotation,
      recognized,
      refused: false,
      inferenceAttempted,
      reason: recognized ? null : 'the slice crop produced no text',
    }
  } catch {
    reportWarning('A document-inspection slice crop failed')
    // The local failure is reported with a fixed technical category instead
    // of the raw exception, so no consumer exception can leak into the
    // diagnostic answer. The geometry the reader did compute is kept, so a
    // failure after preparation is still comparable in original-image pixels.
    return {
      id: request.id,
      blockId: request.blockId,
      coordinateSpace: 'original-image',
      bounds,
      inputWidth: inputSize.width,
      inputHeight: inputSize.height,
      text: null,
      alignment: [],
      rotation,
      recognized: false,
      refused: false,
      inferenceAttempted,
      reason: 'the slice crop failed',
    }
  }
}
