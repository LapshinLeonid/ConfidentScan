import type {
  OCRDocument as NeutralOCRDocument,
  TextBlock as NeutralTextBlock,
} from '@confidentscan/ocr-core'

import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type { MedicalPreprocessingDiagnostics } from '@/domain/ocr/OCRPreprocessing.ts'

/**
 * Medical extension of the neutral OCR result.
 *
 * The neutral {@link NeutralOCRDocument} lives in `@confidentscan/ocr-core` and carries
 * only the engine-agnostic recognition data: the source image size, the full
 * text, the recognized blocks with their coordinates, confidence and oriented
 * geometry, the native Tesseract hierarchy and the preprocessing diagnostics.
 *
 * This module adds the medical-only enrichment the discharge parser needs on
 * top of that neutral result, without weakening the neutral contract and
 * without falling back to an untyped payload:
 *
 * - a {@link MedicalTextBlock} keeps the bounded prefix re-recognition evidence
 *   and its skip reason next to the neutral block fields;
 * - a {@link MedicalOCRDocument} is a neutral document whose blocks are the
 *   medical blocks.
 *
 * The medical fields stay optional, so an engine or a fixture that produces a
 * plain neutral block keeps its previous shape. The raw recognition, the
 * coordinates and the confidence are never rewritten: the extension only
 * attaches the additional evidence.
 */

/**
 * A recognized text block enriched with the medical prefix-retry evidence.
 *
 * The neutral fields (identifier, text, confidence, bounds, rotation) are
 * inherited unchanged. The medical-only fields describe the bounded
 * re-recognition of an incomplete ICD-10 `48` prefix and are absent for a block
 * that was not a diagnosis-prefix candidate.
 */
export interface MedicalTextBlock extends NeutralTextBlock {
  /**
   * Bounded prefix re-recognition evidence of the block, or absent.
   *
   * Present only for a block whose decoded text looked like an incomplete
   * ICD-10 `48` code prefix and that was re-read from two bounded crops of the
   * same working image. The evidence is attached to the block, so a consumer
   * can tie a restored code to the exact recognized line even after empty
   * blocks were filtered out. The raw recognition and the block text are never
   * rewritten; the evidence only carries the bounded alternatives.
   */
  readonly prefixRetry?: DiagnosisPrefixRetryEvidence

  /** Actual skip reason for a diagnosis-like block, absent for unrelated text. */
  readonly prefixRetrySkippedReason?: string
}

/**
 * A neutral OCR result whose blocks carry the medical prefix-retry evidence.
 *
 * Every other neutral field is inherited unchanged, so the medical document is
 * assignable wherever the neutral {@link NeutralOCRDocument} is expected while
 * the medical consumers can still read the prefix-retry evidence from the
 * blocks.
 */
export interface MedicalOCRDocument extends NeutralOCRDocument {
  /** Recognized text blocks in reading order, with the medical evidence. */
  readonly blocks: readonly MedicalTextBlock[]

  /**
   * Preprocessing the engine applied to the image before recognition.
   *
   * The neutral document describes the raster preprocessing with the neutral
   * `@confidentscan/image-processing` contract; the medical document narrows it to
   * {@link MedicalPreprocessingDiagnostics}, which adds the medical
   * bottom-interface-band observation on top of the neutral deskew data. Absent
   * when the engine reports no preprocessing detail (for example a document
   * produced by an engine that performs none).
   */
  readonly preprocessing?: MedicalPreprocessingDiagnostics
}

/**
 * Recognized text block used across the application.
 *
 * The application models the medical discharge, so the block it reads and
 * writes is the {@link MedicalTextBlock}. Consumers that only need the neutral
 * fields can depend on the `@confidentscan/ocr-core` {@link NeutralTextBlock} instead.
 */
export type TextBlock = MedicalTextBlock

/** Structured OCR output used across the application. */
export type OCRDocument = MedicalOCRDocument
