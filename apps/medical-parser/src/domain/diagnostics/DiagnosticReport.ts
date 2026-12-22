import type { LayoutDecisionTrace } from '@/domain/document/LayoutDecisionTrace.ts'
import type { SectionProvenance } from '@/domain/document/DocumentSection.ts'
import type { DocumentRegionSelection } from '@/domain/document/DocumentRegionSelection.ts'
import type { DocumentSectionType } from '@/domain/document/DocumentSection.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { TextParagraph } from '@/domain/document/TextParagraph.ts'
import type {
  DiagnosisExtractionDiagnostics,
  FullNameCleanupDiagnostics,
  MedicalHistoryCleanupDiagnostics,
} from '@/domain/extraction/ExtractionDetails.ts'
import type {
  FieldEvidence,
  FieldReasonCode,
  FieldResultStatus,
  FieldWarning,
} from '@/domain/extraction/FieldResult.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import type { MedicalPreprocessingDiagnostics } from '@/domain/ocr/OCRPreprocessing.ts'

/**
 * Target fields described by a diagnostic report.
 *
 * The keys mirror the four fields of the export contract so a report can be
 * read next to the produced Excel file. Declared as a constant tuple so the
 * matching union type can be derived from it and the fields can also be
 * inspected at runtime.
 */
export const DIAGNOSTIC_FIELD_KEYS = [
  'fullName',
  'inpatientDays',
  'medicalHistory',
  'atrialFibrillationType',
] as const

/** Identifier of a field described by a diagnostic report. */
export type DiagnosticFieldKey = (typeof DIAGNOSTIC_FIELD_KEYS)[number]

/**
 * Diagnostic view of the OCR stage of a single image.
 *
 * The payload mirrors {@link OCRDocument} so a report shows exactly what the
 * OCR stage produced: the full recognized text and every recognized block with
 * its bounding box and confidence.
 */
export interface OCRDiagnostics {
  /** Width of the source image in pixels. */
  readonly imageWidth: number

  /** Height of the source image in pixels. */
  readonly imageHeight: number

  /** Full recognized text of the image. */
  readonly text: string

  /** Recognized text blocks in reading order. */
  readonly blocks: readonly TextBlock[]
}

/**
 * Source blocks that make up one resulting layout line.
 *
 * The identifiers let a reader follow an OCR block through the report: the
 * `blockIds` are the identifiers of the flat {@link TextBlock}s that were
 * grouped into the line (as listed in the OCR stage), while `nativeLineId` is
 * the identifier of the native Tesseract line the resulting line was taken from
 * when the native segmentation was used. `nativeLineId` is `null` for a line
 * reconstructed geometrically or for a native line that carries no identifier.
 */
export interface LayoutLineBlocks {
  /** Zero-based position of the line in the document reading order. */
  readonly order: number

  /** Identifiers of the OCR blocks grouped into the line, in reading order. */
  readonly blockIds: readonly string[]

  /** Identifier of the source native Tesseract line, or `null`. */
  readonly nativeLineId: string | null
}

/**
 * Aggregate geometry of a set of line-like text blocks.
 *
 * Every figure is a number derived from the blocks alone: the thickness and
 * length are taken from the oriented geometry when it is usable and from the
 * axis-aligned bounding box otherwise. A missing observation is reported as
 * `null` rather than a fabricated `0`, so "no data" can be told apart from "a
 * real zero". The figures describe the source-scale pixel geometry of the
 * recognized line blocks; they are diagnostic only and never drive a decision.
 */
export interface SourceTextGeometrySummary {
  /** Number of blocks the summary was built from. */
  readonly totalBlocks: number

  /** Number of long blocks that contributed a thickness observation. */
  readonly eligibleCount: number

  /** Median thickness of the eligible blocks, or `null` when there are none. */
  readonly medianThicknessPx: number | null

  /**
   * Nearest-rank p10 thickness of the eligible blocks, or `null` when there
   * are none.
   *
   * The rank is `max(1, ceil(0.1 * N))` over the thicknesses sorted ascending,
   * so a small sample still yields its smallest observation instead of a value
   * interpolated beyond the data.
   */
  readonly p10ThicknessPx: number | null

  /**
   * Median length per recognized character of the eligible blocks, or `null`
   * when there are none.
   */
  readonly medianLengthPerRecognizedCharacterPx: number | null

  /** Number of eligible blocks whose thickness is at most the small bound. */
  readonly smallThicknessCount: number

  /** Number of blocks that carried a valid confidence. */
  readonly validConfidenceCount: number

  /** Median confidence of the valid blocks, or `null` when there are none. */
  readonly medianConfidence: number | null
}

/**
 * How the source-text geometry of a document was obtained.
 *
 * `non-native-line-block-proxy` means the metric was computed from OCR blocks
 * that represent whole lines (an engine without a native hierarchy, such as
 * PaddleOCR), so the thickness is a usable proxy for the line thickness.
 * `unavailable` means the OCR blocks are words (a native Tesseract hierarchy
 * was present), so the same statistic would describe word thickness rather
 * than line thickness and is therefore not reported.
 */
export type SourceTextGeometryKind = 'non-native-line-block-proxy' | 'unavailable'

/**
 * Diagnostic view of the recognized source-text geometry of one image.
 *
 * The payload separates the raw OCR blocks from the effective blocks of the
 * selected layout, so the two can be compared without mixing objects, and
 * records the source raster size the coordinates are expressed against. It
 * carries numbers only: no recognized text, no names and no other personal
 * data. The geometry is a diagnostic measurement and never feeds admission
 * control, filtering or any automatic decision.
 */
export interface SourceTextGeometryDiagnostics {
  /** Coordinate basis the figures are expressed in. */
  readonly basis: 'source-scale-canonical-px'

  /** How the metric was obtained, or why it is unavailable. */
  readonly kind: SourceTextGeometryKind

  /** Reason the metric is unavailable, or `null` when it was computed. */
  readonly unavailableReason: string | null

  /** Statistics over the raw OCR blocks, or `null` when unavailable. */
  readonly raw: SourceTextGeometrySummary | null

  /** Statistics over the effective layout blocks, or `null` when unavailable. */
  readonly effective: SourceTextGeometrySummary | null

  /** Width of the source image in pixels. */
  readonly sourceImageWidth: number

  /** Height of the source image in pixels. */
  readonly sourceImageHeight: number
}

/**
 * Diagnostic view of the layout analysis of a single image.
 *
 * The payload carries the mode selected for the run, the resulting lines and
 * paragraphs that were handed to the structure analysis, and the lines and
 * paragraphs of the native Tesseract segmentation, together with the reading
 * order used to assemble the document text. Keeping both the selected and the
 * native structure lets a report tell a correct recognition apart from a wrong
 * spatial grouping and compare the two sources on one OCR result.
 */
export interface LayoutDiagnostics {
  /** Metadata-only geometric selection trace. */
  readonly regionSelection?: DocumentRegionSelection
  readonly decisionTrace?: LayoutDecisionTrace

  /** Layout source requested for the run. */
  readonly mode: LayoutMode

  /**
   * Layout source the analysis actually used.
   *
   * Equal to {@link LayoutDiagnostics.mode} when the requested source was
   * usable, and `geometric` when a requested native mode transparently fell back
   * to the geometric reconstruction, so the two can be compared directly.
   */
  readonly effectiveMode: LayoutMode

  /** Whether the OCR result carried a usable native Tesseract hierarchy. */
  readonly hasNativeHierarchy: boolean

  /** Number of lines the native Tesseract hierarchy carried. */
  readonly nativeLineCount: number

  /** Number of lines the analysis handed to the structure analysis. */
  readonly resultingLineCount: number

  /**
   * Whether a requested native mode fell back to the geometric reconstruction.
   *
   * `true` only when the native mode was requested but no usable native
   * hierarchy was available, so a fallback is never reported for an explicit
   * geometric mode.
   */
  readonly fallback: boolean

  /**
   * Lines produced by the selected mode, in reading order.
   *
   * These are the lines that were handed to the document structure analysis.
   */
  readonly lines: readonly TextLine[]

  /**
   * Paragraphs produced by the selected mode, in reading order.
   *
   * These are the paragraphs that were handed to the document structure
   * analysis.
   */
  readonly paragraphs: readonly TextParagraph[]

  /**
   * Lines of the native Tesseract segmentation, in engine reading order.
   *
   * Empty when the OCR result carries no native hierarchy, so a document
   * recognized without it keeps an empty native section instead of falling
   * back to the reconstructed lines.
   */
  readonly nativeLines: readonly TextLine[]

  /**
   * Paragraphs of the native Tesseract segmentation, in engine reading order.
   *
   * Empty when the OCR result carries no native hierarchy.
   */
  readonly nativeParagraphs: readonly TextParagraph[]

  /**
   * Reason the native Tesseract segmentation could not be used, or `null`.
   *
   * Set when the native mode was requested (explicitly or by default) but the
   * OCR result carried no usable native hierarchy, so the layout analysis
   * transparently fell back to the geometric reconstruction. `null` means the
   * selected source was used as requested, either the native hierarchy or an
   * explicit geometric reconstruction.
   */
  readonly fallbackReason: string | null

  /**
   * Source blocks of every resulting line, in reading order.
   *
   * Index-aligned with {@link LayoutDiagnostics.lines}, so the `i`-th entry
   * describes the `i`-th resulting line and lets a report match a block between
   * the OCR blocks, the native lines and the resulting lines.
   */
  readonly lineBlocks: readonly LayoutLineBlocks[]

  /** Document text assembled from the lines in reading order. */
  readonly readingOrderText: string
}

/**
 * Diagnostic view of a single target section.
 *
 * Every known section type is described, including the ones that were not
 * found, so a report makes clear which section was missing. The `matchedCaption`
 * and `matchScore` describe the result of comparing the recognized heading with
 * the expected captions, while `bestScore` records how close the best-matching
 * line came to a missing section so a near miss is visible at a glance.
 */
export interface SectionDiagnostics {
  /** Membership from the section actually used by extraction. */
  readonly provenance?: SectionProvenance
  /** Kind of the section. */
  readonly type: DocumentSectionType

  /** Whether the section was found in the document. */
  readonly found: boolean

  /** Recognized heading of the section, or `null` when it was not found. */
  readonly title: string | null

  /** Text of the section body, or an empty string when it was not found. */
  readonly text: string

  /** Bounding box of the section, or `null` when it was not found. */
  readonly bounds: TextBounds | null

  /** Expected caption the recognized heading matched, or `null`. */
  readonly matchedCaption: string | null

  /** Similarity score of the accepted heading match, or `null`. */
  readonly matchScore: number | null

  /**
   * Highest similarity observed for the section among the analyzed lines.
   *
   * Only set for a section that was not found, so a near miss just below the
   * match threshold can be read directly from the report. It is `null` when the
   * section was found or no lines were analyzed.
   */
  readonly bestScore: number | null
}

/**
 * Extraction detail types shared with the extraction domain.
 *
 * The records describe how a field value was obtained without repeating the
 * final value or copying the whole OCR document. They live in the extraction
 * domain and are re-exported here so the diagnostic report and the extraction
 * keep a single source of truth.
 */
export type {
  DiagnosisCodeRestorationDiagnostics,
  DiagnosisExtractionDiagnostics,
  DiagnosisExtractionOutcome,
  FullNameCleanupDiagnostics,
  MedicalHistoryCleanupDiagnostics,
  RejectedMedicalHistoryFragment,
  RemovedFullNameToken,
  RemovedMedicalHistoryFragment,
} from '@/domain/extraction/ExtractionDetails.ts'

/**
 * Extraction outcome types shared with the extraction domain.
 *
 * Re-exported so a consumer of the diagnostic report reads the field status,
 * reason code, warnings and evidence through the same contract the extraction
 * produces them with, instead of a second, drifting copy.
 */
export type {
  FieldEvidence,
  FieldReasonCode,
  FieldResultStatus,
  FieldWarning,
} from '@/domain/extraction/FieldResult.ts'

/**
 * Status of a target field in a diagnostic report.
 *
 * Mirrors {@link FieldResultStatus} and adds `unavailable` for a document that
 * carries no extraction result at all, so a report can tell "the extractor ran
 * and did not accept a value" apart from "no extraction result exists".
 */
export type DiagnosticFieldStatus = FieldResultStatus | 'unavailable'

/**
 * Diagnostic view of a single extracted field.
 *
 * The payload records where the value came from and how it was obtained, so a
 * report can tell an unrecognized caption apart from a caption that was found
 * but carried no value. `missingReason` is set when no value could be produced.
 * The `status`, `reasonCode`, `warnings` and `evidence` fields are read from the
 * structured extraction result of the same run, so the report describes the
 * outcome the pipeline actually produced instead of re-deriving it.
 */
export interface FieldDiagnostics {
  /** Identifier of the field. */
  readonly key: DiagnosticFieldKey

  /** Extracted value, or `null` when it could not be extracted. */
  readonly value: string | null

  /**
   * Outcome status of the extraction of the field.
   *
   * Read from the structured result of the same run. `unavailable` means the
   * document carries no extraction result, so the extraction never ran.
   */
  readonly status: DiagnosticFieldStatus

  /**
   * Stable machine code of the reason no value was produced, or `null`.
   *
   * Read from the structured result: `null` when the field was extracted (or
   * when no result is available), and the extractor's reason code otherwise.
   */
  readonly reasonCode: FieldReasonCode | null

  /**
   * Typed warnings attached to the field result; empty when there are none.
   *
   * Read from the structured result, so a warning such as an unrestored ICD
   * prefix is surfaced without downgrading the value.
   */
  readonly warnings: readonly FieldWarning[]

  /**
   * Real source references backing the field result; empty when there are none.
   *
   * Read from the structured result, so a report points at the same sections,
   * lines and blocks the extraction used without re-deriving them.
   */
  readonly evidence: readonly FieldEvidence[]

  /** Section the value was read from, or `null` for a layout-level field. */
  readonly sourceSection: DocumentSectionType | null

  /** Expected caption the recognized signature matched, or `null`. */
  readonly matchedCaption: string | null

  /** Recognized signature that was matched, or `null`. */
  readonly recognizedCaption: string | null

  /** Text fragment the value was derived from, or `null`. */
  readonly sourceText: string | null

  /** Similarity score of the accepted signature match, or `null`. */
  readonly matchScore: number | null

  /** Reason no value was produced, or `null` when the value was extracted. */
  readonly missingReason: string | null

  /**
   * Full-name cleanup detail, present only for the full-name field.
   *
   * `null` for every other field, and for the full-name field when no value was
   * extracted.
   */
  readonly fullNameCleanup: FullNameCleanupDiagnostics | null

  /**
   * Diagnosis extraction detail, present only for the atrial-fibrillation field.
   *
   * `null` for every other field.
   */
  readonly diagnosis: DiagnosisExtractionDiagnostics | null

  /**
   * Medical-history cleanup detail, present only for the medical-history field.
   *
   * `null` for every other field. For the medical-history field it always
   * carries the removed and rejected fragments (each possibly empty), so an
   * untouched value is reported as `no changes` instead of being omitted.
   */
  readonly medicalHistoryCleanup: MedicalHistoryCleanupDiagnostics | null
}

/** Status of a document inside a diagnostic report. */
export type DiagnosticDocumentStatus = 'completed' | 'failed'

/**
 * Diagnostic information collected for a single processed image.
 *
 * The stages are recorded in pipeline order (OCR, layout, sections, fields) so
 * a reader can walk them top to bottom and find the first stage that deviated
 * from the expected result. A document that failed before a stage completed
 * carries `null` for that stage together with the `errorMessage`.
 */
export interface DocumentDiagnostics {
  /** Identifier of the source document. */
  readonly documentId: string

  /** File name of the source image. */
  readonly fileName: string

  /** Outcome of processing the document. */
  readonly status: DiagnosticDocumentStatus

  /** Failure explanation, present when the document failed. */
  readonly errorMessage: string | null

  /**
   * Preprocessing the engine applied before OCR, or `null` when recognition
   * did not run.
   *
   * Carries the applied steps and, for deskew, whether it ran and with what
   * angle, so a report can tell a correct preprocessing apart from a silent
   * fallback to the original image.
   */
  readonly preprocessing: MedicalPreprocessingDiagnostics | null

  /** OCR result, or `null` when recognition did not complete. */
  readonly ocr: OCRDiagnostics | null

  /** Layout analysis result, or `null` when recognition did not complete. */
  readonly layout: LayoutDiagnostics | null

  /**
   * Recognized source-text geometry, or absent when it was not measured.
   *
   * Present for a document that produced an OCR result, so the raw and
   * effective line-block geometry can be compared next to the layout. It is a
   * diagnostic measurement only and never affects extraction or export.
   */
  readonly sourceTextGeometry?: SourceTextGeometryDiagnostics

  /** Sections found in the document, including the missing ones. */
  readonly sections: readonly SectionDiagnostics[]

  /** Extracted fields, one entry per target field. */
  readonly fields: readonly FieldDiagnostics[]
}

/**
 * Diagnostic information collected for a whole batch.
 *
 * The documents are kept in processing order, so a report lists the images in
 * the same order in which they were processed.
 */
export interface DiagnosticsReport {
  /** Version of the application that produced the report. */
  readonly applicationVersion: string

  /**
   * Commit (or build identifier) the application was built from.
   *
   * The version alone cannot identify the exact code: it is derived from a
   * release tag and can lag behind the working tree, so the commit is recorded
   * next to it to tell which revision produced a report.
   */
  readonly applicationCommit: string

  /** Moment the report was produced. */
  readonly processingDate: string

  /**
   * Whether image preprocessing was applied before OCR for the reported run.
   *
   * The value describes the mode the reported run actually used, so two
   * reports can be told apart by whether preprocessing was on or off. It is
   * captured with the report and never reflects the current user setting, so
   * toggling the option after a run does not change an existing report.
   */
  readonly preprocessingEnabled: boolean

  /** Per-image diagnostics, in processing order. */
  readonly documents: readonly DocumentDiagnostics[]
}

/**
 * Check whether a value is a known diagnostic field key.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link DIAGNOSTIC_FIELD_KEYS}.
 */
export function isDiagnosticFieldKey(value: unknown): value is DiagnosticFieldKey {
  return typeof value === 'string' && (DIAGNOSTIC_FIELD_KEYS as readonly string[]).includes(value)
}
