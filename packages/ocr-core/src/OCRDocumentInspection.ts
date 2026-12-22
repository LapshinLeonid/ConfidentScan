/**
 * Neutral, read-only inspection of a finished recognized document.
 *
 * The OCR engine recognizes every detected region once and maps the surviving
 * lines to a neutral {@link OCRDocument}. A consumer that wants to compare the
 * mapped blocks with a bounded re-read of a fragment of the *same* working
 * image needs two things the document does not carry: the link between a
 * surviving block and its first-pass line, and a technical operation that
 * re-reads a fragment of that line.
 *
 * This module defines that narrow observer contract:
 *
 * - the engine exposes the finished {@link OCRDocument} together with the
 *   bindings of its surviving blocks to the first-pass lines
 *   ({@link OCRDocumentBlockBinding});
 * - it exposes exactly one technical operation, {@link OCRLineSliceReader}:
 *   re-read a bounded slice of one existing line along its baseline and report
 *   the decoded text and geometry;
 * - a consumer-supplied {@link OCRRecognizedDocumentInspector} observes the
 *   document and may call that operation a bounded number of times.
 *
 * The observer is strictly diagnostic: it never returns a replacement for the
 * recognized text, its exception never changes the document, and the slice
 * reader is only valid for the duration of the observer call. No session,
 * raster handle or model is ever handed to the consumer.
 */

import type { OCRDocument } from './OCRDocument.ts'
import type { TextBounds } from './TextBounds.ts'
import type { OCRRecognitionAlignmentStep, OCRRecognitionLine } from './OCRAdditionalRecognition.ts'

/** Oriented geometry of a re-read slice, in original-image pixels. */
export interface OCRLineSliceRotation {
  /** Rotation of the slice's baseline in radians. */
  readonly angle: number

  /** Extent of the slice along its baseline, in original-image pixels. */
  readonly length: number

  /** Extent of the slice across its baseline, in original-image pixels. */
  readonly thickness: number
}

/**
 * Binding of one surviving document block to its first-pass recognized line.
 *
 * The binding is what makes a slice request unambiguous: the `blockId` is the
 * identifier of the block in {@link OCRDocument.blocks}, and `line` is the
 * neutral first-pass description of the very line that produced it, including
 * its working-image geometry and, for a slanted line, its oriented extents.
 */
export interface OCRDocumentBlockBinding {
  /** Identifier of the block in {@link OCRDocument.blocks}. */
  readonly blockId: string

  /** Neutral first-pass line the block was mapped from. */
  readonly line: OCRRecognitionLine
}

/**
 * One request to re-read a slice of an existing line.
 *
 * The slice is expressed as fractions of the line's length *along its
 * baseline*, not of its axis-aligned bounding rectangle: `start` and `end` must
 * satisfy `0 <= start < end <= 1`, where `0` is the start and `1` the end of
 * the line's baseline. Every request must target the same `blockId` and carry a
 * unique `id`.
 */
export interface OCRLineSliceRequest {
  /** Caller-chosen identifier echoed back on the matching result. */
  readonly id: string

  /** Identifier of the block whose line is re-read. */
  readonly blockId: string

  /** Start of the slice, as a fraction of the line's baseline length. */
  readonly start: number

  /** End of the slice, as a fraction of the line's baseline length. */
  readonly end: number
}

/**
 * Outcome of re-reading one slice of a line.
 *
 * The result tells a refusal apart from a real re-read by three independent
 * facts, so a consumer never has to parse free text:
 *
 * - `refused` is `true` when the engine declined the request *before* drawing
 *   any crop (unknown block, a slice that is not the first for its block, a
 *   duplicate identifier, an exhausted budget or a degenerate interval); a
 *   refusal spends no inference and carries no text or geometry.
 * - `inferenceAttempted` is `true only when the engine actually called the
 *   recognizer for this slice — including a call that then produced no output
 *   or empty text — and stays `false` for a refusal or for a failure that
 *   happened before the recognizer ran (a raster or tensor preparation error).
 * - `recognized` is `true` only when the slice produced usable text; otherwise
 *   `text` is `null` and `reason` explains why.
 *
 * The bounds and the oriented extents are expressed in the original-image
 * coordinate system, so a consumer can record them as evidence without knowing
 * the working-to-original scale; they are `null` only when the request was
 * refused.
 */
export interface OCRLineSliceResult {
  /** Identifier of the matching {@link OCRLineSliceRequest}. */
  readonly id: string

  /** Identifier of the block the slice belongs to. */
  readonly blockId: string

  /** Coordinate system the bounds and rotation are expressed in. */
  readonly coordinateSpace: 'original-image'

  /** Bounds of the slice in original-image pixels, or `null` when refused. */
  readonly bounds: TextBounds | null

  /** Recognizer input width in pixels, or `0` when refused. */
  readonly inputWidth: number

  /** Recognizer input height in pixels, or `0` when refused. */
  readonly inputHeight: number

  /** Decoded text of the slice, or `null` when no usable text was produced. */
  readonly text: string | null

  /** CTC alignment of the slice decode, in reading order. */
  readonly alignment: readonly OCRRecognitionAlignmentStep[]

  /** Oriented geometry of the slice, or `null` when refused. */
  readonly rotation: OCRLineSliceRotation | null

  /** Whether the slice produced usable text. */
  readonly recognized: boolean

  /**
   * Whether the engine refused the request without drawing any crop.
   *
   * A refusal is a safe, local answer: the request was malformed, unknown,
   * duplicated, out of budget, targeted another block or covered a degenerate
   * interval, so no recognizer run was spent and no geometry was computed.
   */
  readonly refused: boolean

  /**
   * Whether the engine attempted a recognizer inference for this slice.
   *
   * The flag is set immediately before the recognizer session is run, so it is
   * `true` for a successful slice, for a slice whose decode was empty and for a
   * slice whose model call failed after the crop was prepared; it stays `false`
   * for a refusal and for a failure of the raster or tensor preparation that
   * happened before the recognizer ran.
   */
  readonly inferenceAttempted: boolean

  /** Reason the slice was refused or produced no text, or `null` on success. */
  readonly reason: string | null
}

/**
 * Technical operation the engine offers to an inspector.
 *
 * The engine re-reads the requested slices of the current working image with
 * the recognizer it already holds, in request order, and reports one result per
 * request. Every slice belongs to one existing block and is re-read at most
 * once; the operation never runs the detector. It is bounded by the engine: at
 * most a small fixed number of recognizer runs is spent per document, and a
 * request beyond that budget, a request for an unknown block or a degenerate
 * interval is refused without spending an inference.
 */
export type OCRLineSliceReader = (
  requests: readonly OCRLineSliceRequest[],
) => Promise<readonly OCRLineSliceResult[]>

/**
 * Everything an inspector receives for one recognition.
 *
 * The document is the finished, ordinary result — including any prefix retry
 * evidence and preprocessing metadata the engine already applied — and the
 * bindings link its surviving blocks to the first-pass lines. The inspector
 * must not retain {@link recognizeLineSlices} beyond its own call: the reader
 * is invalidated as soon as the call returns or throws.
 */
export interface OCRRecognizedDocumentInspectionContext {
  /** Finished recognized document, read-only. */
  readonly document: OCRDocument

  /** Bindings of the surviving blocks to their first-pass lines. */
  readonly blocks: readonly OCRDocumentBlockBinding[]

  /** Technical operation that re-reads bounded slices of an existing line. */
  readonly recognizeLineSlices: OCRLineSliceReader

  /**
   * Best-effort reporter of a non-fatal issue of the inspection.
   *
   * The engine records the message as a recognition-stage warning, next to the
   * warning it emits when the inspector itself throws. The message must not
   * carry recognized text. It is optional so an inspector can be exercised
   * without an engine that collects warnings.
   */
  readonly reportWarning?: (message: string) => void
}

/**
 * Consumer-supplied diagnostic observer of a finished recognized document.
 *
 * The engine calls {@link OCRRecognizedDocumentInspector} once per recognition,
 * after the ordinary document has been formed, and never interprets what the
 * inspector does with it. The observer returns nothing: it cannot replace the
 * recognized text, and its exception is swallowed so the document is kept
 * unchanged. An engine without an inspector performs no inspection at all.
 */
export type OCRRecognizedDocumentInspector = (
  context: OCRRecognizedDocumentInspectionContext,
) => void | Promise<void>
