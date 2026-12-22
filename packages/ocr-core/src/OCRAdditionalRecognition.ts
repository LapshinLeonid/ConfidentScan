/**
 * Neutral extension point for a bounded additional crop recognition.
 *
 * The OCR engine recognizes every detected region once (the first pass). Some
 * applications need a bounded second pass over a few crops of the very same
 * working image, but the decision of *whether* a second pass is worth it, of
 * *which* crops to re-read and of how to *interpret* the re-read text is
 * application policy: the engine must not make medical (or any other
 * application) decisions, and it must not depend on an application policy.
 *
 * This module defines the narrow, engine-neutral mechanism that keeps the two
 * apart:
 *
 * - the engine exposes exactly one technical operation, {@link
 *   OCRAdditionalCropReader}: re-read these bounded crops of the current
 *   working image and report their decoded text and alignment;
 * - the engine offers the neutral first-pass lines to an application-supplied
 *   {@link OCRAdditionalRecognitionStrategy};
 * - the strategy decides which crops to re-read, interprets their text and
 *   returns an opaque, serializable evidence payload per line;
 * - the engine only attaches that payload to the matching line and never
 *   interprets it.
 *
 * The mechanism is bounded: a strategy is invoked at most once per recognition,
 * it receives only the neutral first-pass data and the technical operation, and
 * the payload it returns must be serializable so it can cross a `postMessage`
 * boundary. An engine without a configured strategy performs no additional
 * recognition at all.
 */

import type { TextBounds } from './TextBounds.ts'

/**
 * One step of the recognizer's CTC alignment of a decoded line.
 *
 * The decoder reports, for every emitted glyph, the character range it covers
 * and the time steps it spans. A policy can map a character back onto its
 * horizontal position and, when the recognizer supplied per-step probabilities,
 * onto the glyph's emission confidence.
 */
export interface OCRRecognitionAlignmentStep {
  /** UTF-16 offset of the glyph inside the decoded text. */
  readonly offset: number

  /** UTF-16 length of the glyph inside the decoded text. */
  readonly length: number

  /** First time step of the glyph's consecutive class run. */
  readonly startStep: number

  /** Exclusive end time step of the glyph's consecutive class run. */
  readonly endStepExclusive: number

  /**
   * Probability of the glyph's emission step in the `0..1` range, or absent
   * when the recognizer did not report per-step probabilities.
   */
  readonly confidence?: number
}

/**
 * Oriented extents of a first-pass block along and across its baseline.
 *
 * The extents are expressed in working-image pixels and describe the same
 * region as {@link OCRRecognitionGeometry} when the block is slanted. They are
 * absent for an axis-aligned block, whose extents are simply its width and
 * height.
 */
export interface OCRRecognitionGeometryRotation {
  /** Rotation of the block's baseline in radians. */
  readonly angle: number

  /** Extent of the block along its baseline, in working-image pixels. */
  readonly length: number

  /** Extent of the block across its baseline, in working-image pixels. */
  readonly thickness: number
}

/**
 * Axis-aligned geometry of a first-pass block, in working-image pixels.
 *
 * `rotated` marks a slanted line whose prefix cannot be re-read from an
 * axis-aligned crop, so a policy can skip it.
 */
export interface OCRRecognitionGeometry {
  /** Horizontal offset of the block. */
  readonly x: number

  /** Vertical offset of the block. */
  readonly y: number

  /** Width of the block. */
  readonly width: number

  /** Height of the block. */
  readonly height: number

  /** Whether the block carries a baseline rotation. */
  readonly rotated?: boolean

  /**
   * Oriented extents of the block, present only when it carries a baseline
   * rotation.
   */
  readonly rotation?: OCRRecognitionGeometryRotation
}

/**
 * Neutral description of one first-pass recognized line.
 *
 * The line carries everything an application policy needs to plan a bounded
 * additional recognition without seeing the engine internals: the decoded text,
 * its confidence, its CTC alignment, the number of time steps the recognizer
 * produced and the block geometry. The engine never rewrites the first-pass
 * text; the additional recognition only adds evidence next to it.
 */
export interface OCRRecognitionLine {
  /** Zero-based position of the line in reading order. */
  readonly index: number

  /** Decoded first-pass text of the line. */
  readonly text: string

  /** Confidence of the decoded text, when the recognizer produced one. */
  readonly confidence?: number

  /** CTC alignment of the first-pass decode, in reading order. */
  readonly alignment: readonly OCRRecognitionAlignmentStep[]

  /** Number of time steps the recognizer produced for the line. */
  readonly timeSteps: number

  /** Axis-aligned geometry of the first-pass block. */
  readonly geometry: OCRRecognitionGeometry
}

/**
 * One bounded crop a strategy asks the engine to re-read.
 *
 * The bounds are expressed in the coordinate system of the first-pass line
 * geometry (working-image pixels), so a policy can derive them directly from
 * {@link OCRRecognitionLine.geometry} without knowing the working-to-original
 * scale.
 */
export interface OCRAdditionalCropRequest {
  /** Caller-chosen identifier echoed back on the matching result. */
  readonly id: string

  /** Bounds of the crop in working-image pixels. */
  readonly bounds: TextBounds
}

/**
 * Outcome of re-reading one bounded crop.
 *
 * The bounds are reported in the coordinate system of the original image, so a
 * policy can record them as evidence without knowing the working-to-original
 * scale. `recognized` is `false` when the engine produced no usable text for
 * the crop, in which case `reason` explains why and `text` is `null`; a failure
 * of a single crop is contained and never fails the whole recognition.
 */
export interface OCRAdditionalCropResult {
  /** Identifier of the matching {@link OCRAdditionalCropRequest}. */
  readonly id: string

  /** Bounds of the crop in original-image pixels. */
  readonly bounds: TextBounds

  /** Recognizer input width in pixels. */
  readonly inputWidth: number

  /** Recognizer input height in pixels. */
  readonly inputHeight: number

  /** Decoded text of the crop, or `null` when recognition failed. */
  readonly text: string | null

  /** CTC alignment of the crop decode, in reading order. */
  readonly alignment: readonly OCRRecognitionAlignmentStep[]

  /** Whether the crop produced usable text. */
  readonly recognized: boolean

  /** Reason the crop failed, or `null` when it succeeded. */
  readonly reason: string | null
}

/**
 * Technical operation the engine offers to a strategy.
 *
 * The engine re-reads the requested bounded crops of the current working image
 * with the recognizer it already holds, in request order, and reports one
 * result per request. The operation is bounded by the caller: the engine spends
 * exactly one recognizer run per request and never adds crops of its own.
 */
export type OCRAdditionalCropReader = (
  requests: readonly OCRAdditionalCropRequest[],
) => Promise<readonly OCRAdditionalCropResult[]>

/**
 * Everything a strategy receives for one recognition.
 *
 * The first-pass lines are offered in reading order, together with the single
 * technical operation the engine exposes. A strategy must not retain the
 * operation beyond its own {@link OCRAdditionalRecognitionStrategy.apply} call.
 */
export interface OCRAdditionalRecognitionContext {
  /** Neutral first-pass lines, in reading order. */
  readonly lines: readonly OCRRecognitionLine[]

  /** Technical operation that re-reads bounded crops of the working image. */
  readonly recognizeCrops: OCRAdditionalCropReader

  /**
   * Best-effort reporter of a non-fatal issue of the additional recognition.
   *
   * The engine records the message as a recognition-stage warning, next to the
   * warning it emits when the strategy itself throws. It is optional so a
   * strategy can be exercised without an engine that collects warnings.
   */
  readonly reportWarning?: (message: string) => void
}

/**
 * Opaque evidence a strategy attaches to one first-pass line.
 *
 * The engine stores `evidence` on the matching line and never reads it, so an
 * application can carry any structured payload. The payload must be
 * serializable, because the recognized document crosses a `postMessage`
 * boundary on its way back to the main thread.
 */
export interface OCRAdditionalRecognitionResult {
  /** Index of the first-pass line the evidence belongs to. */
  readonly lineIndex: number

  /** Application-defined, serializable evidence for the line. */
  readonly evidence: unknown
}

/**
 * Application-supplied policy for a bounded additional crop recognition.
 *
 * The engine calls {@link OCRAdditionalRecognitionStrategy.apply} at most once
 * per recognition, after the first pass, and attaches every returned evidence
 * payload to the matching line. An engine without a strategy performs no
 * additional recognition, so the neutral default is "no policy".
 */
export interface OCRAdditionalRecognitionStrategy {
  /**
   * Plan and interpret the additional recognition of one recognition run.
   *
   * Args:
   *   context: First-pass lines and the technical crop re-reader.
   *
   * Returns:
   *   One evidence payload per line the strategy wants to enrich. A line that
   *   is not returned keeps the first-pass result untouched.
   */
  apply(
    context: OCRAdditionalRecognitionContext,
  ): Promise<readonly OCRAdditionalRecognitionResult[]>
}
