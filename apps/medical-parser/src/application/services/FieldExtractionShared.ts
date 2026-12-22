import type { DocumentSection, DocumentSectionType } from '@/domain/document/DocumentSection.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type {
  RejectedMedicalHistoryFragment,
  RemovedFullNameToken,
  RemovedMedicalHistoryFragment,
} from '@/domain/diagnostics/DiagnosticReport.ts'
import type {
  FieldEvidence,
  FieldReasonCode,
  FieldWarning,
  NotFoundReasonCode,
} from '@/domain/extraction/index.ts'

/** Section that carries the patient full name. */
export const PATIENT_INFO_SECTION = 'patientInfo'

/** Options that tune how a field caption is located. */
export interface FieldCaptionMatchOptions {
  /**
   * How much the field threshold may be lowered for a caption window that looks
   * like a label (a signature followed by a colon).
   *
   * Defaults to `0.05` and is clamped to the closed range `[0, 1]`. The value
   * `0` restores the strict behaviour, and the global
   * {@link FIELD_MATCH_THRESHOLD} is never changed.
   */
  readonly headingMatchRelaxation?: number
}

/**
 * A token the full-name cleanup removed from a recognized value.
 *
 * Re-exported from the diagnostic model so the cleanup detail and the report
 * share a single source of truth and cannot drift apart.
 */
export type { RemovedFullNameToken }

/**
 * Detailed outcome of extracting a single field value.
 *
 * The record describes not only the produced value but also how it was
 * obtained, which lets a diagnostic report explain a missing or wrong value
 * without re-running the extraction. Every field is optional except `value`
 * and `missingReason`: a successfully extracted value leaves `missingReason`
 * `null`, a missing value carries the reason instead.
 */
export interface FieldExtractionDetail {
  /** Extracted value, or `null` when it could not be extracted. */
  readonly value: string | null

  /** Known caption that produced the accepted signature match, or `null`. */
  readonly matchedCaption: string | null

  /** Recognized signature the caption was matched against, or `null`. */
  readonly recognizedCaption: string | null

  /** Similarity score of the accepted signature match, or `null`. */
  readonly matchScore: number | null

  /** Text fragment the value was derived from, or `null`. */
  readonly sourceText: string | null

  /** Reason no value was produced, or `null` when a value was extracted. */
  readonly missingReason: string | null

  /**
   * Value as it was recognized before the full-name cleanup.
   *
   * Set only when the full-name cleanup removed a stray token, so a diagnostic
   * report can show what the OCR produced next to the cleaned value. It is
   * `null` (or absent) when the value was kept as recognized or when no value
   * was extracted.
   */
  readonly recognizedValue?: string | null

  /**
   * Reason the full-name cleanup changed the recognized value, or `null`.
   *
   * Set together with {@link recognizedValue} so a diagnostic report can
   * explain why the value differs from the recognized one.
   */
  readonly cleanupReason?: string | null

  /**
   * Tokens the full-name cleanup removed from the recognized value.
   *
   * Set only for the full-name field, and only when the cleanup dropped at
   * least one token; an untouched value carries an empty list. Every entry
   * names the token and the reason it was removed, so a report can show exactly
   * which characters were dropped.
   */
  readonly removedTokens?: readonly RemovedFullNameToken[]

  /**
   * Fragments the medical-history cleanup removed from the tail of the section.
   *
   * Set only for the medical-history field, and only when at least one fragment
   * was removed; an untouched section carries an empty list. Every entry names
   * the removed fragment and the geometric evidence the removal was based on,
   * while {@link FieldExtractionDetail.sourceText} stays the full section text.
   */
  readonly removedFragments?: readonly RemovedMedicalHistoryFragment[]

  /**
   * Candidates the medical-history cleanup inspected and rejected.
   *
   * Set only for the medical-history field, and only when the cleanup ran
   * against a usable band and considered a concrete tail candidate that no rule
   * accepted; an untouched section carries an empty list. Each entry names the
   * rule and the reason the candidate was turned down, so a report can tell a
   * value that was never a candidate apart from one that was examined.
   */
  readonly rejectedFragments?: readonly RejectedMedicalHistoryFragment[]

  /**
   * Stable machine code of the reason no value was produced, or `null` when a
   * value was extracted.
   *
   * The code lets the structured result distinguish a genuinely missing value
   * from a candidate that was found and explicitly rejected, so a consumer can
   * branch on the outcome without parsing {@link missingReason}.
   */
  readonly reasonCode: FieldReasonCode | null

  /** Typed warnings attached to the extraction; empty when there are none. */
  readonly warnings: readonly FieldWarning[]

  /**
   * Real source references backing the extraction.
   *
   * Empty when no source element could be referenced honestly, so a consumer
   * never reads a fabricated coordinate or block identifier.
   */
  readonly evidence: readonly FieldEvidence[]
}

/**
 * Build a detail that carries only a missing reason.
 *
 * Args:
 *   reason: Human-readable explanation of the miss.
 *   reasonCode: Concrete machine code of the miss; defaults to the general
 *     `value-not-found` when a more specific cause is not established.
 *
 * Returns:
 *   A detail whose value is `null` and whose reason code describes the miss.
 */
export function missingExtraction(
  reason: string,
  reasonCode: NotFoundReasonCode = 'value-not-found',
): FieldExtractionDetail {
  return {
    value: null,
    matchedCaption: null,
    recognizedCaption: null,
    matchScore: null,
    sourceText: null,
    missingReason: reason,
    reasonCode,
    warnings: [],
    evidence: [],
  }
}

/**
 * Build a detail for a field whose extractor threw an unexpected error.
 *
 * The reason code is `extractor-failure`, deliberately distinct from the
 * `value-not-found` of {@link missingExtraction}, so the structured result
 * records a technical failure of the field rather than an ordinary miss.
 *
 * Args:
 *   reason: Human-readable explanation of the failure.
 *
 * Returns:
 *   A detail whose value is `null` and whose reason code marks an error.
 */
export function failedExtraction(reason: string): FieldExtractionDetail {
  return { ...missingExtraction(reason), reasonCode: 'extractor-failure' }
}

/**
 * Build section-level evidence for a value read from a whole section.
 *
 * Only what the algorithm actually knows is recorded: the section type, the
 * bounding box of the section and the identifiers of the section body blocks
 * when the structural analysis captured them. The precision is `approximate`
 * because the value was located somewhere inside the section, not in a single
 * measured line, so the section is never presented as the exact position of the
 * field.
 *
 * Args:
 *   section: The section the value was read from.
 *
 * Returns:
 *   A {@link FieldEvidence} describing the section as the source.
 */
export function sectionEvidence(section: DocumentSection): FieldEvidence {
  return {
    section: section.type,
    lineOrders: [],
    blockIds: section.provenance ? [...section.provenance.bodyBlockIds] : [],
    geometry: { basis: 'source-scale-canonical-px', bounds: section.bounds },
    precision: 'approximate',
  }
}

/**
 * Build line-level evidence for a value read from a single layout line.
 *
 * The reading-order position, the bounding box and the source block identifiers
 * of the line are recorded verbatim, so the evidence points at a real measured
 * element and never at an invented coordinate. The precision is `exact` because
 * the value was read from this concrete line.
 *
 * Args:
 *   line: The layout line the value was read from.
 *   section: Section the line belongs to, or `null` for a layout-level field.
 *
 * Returns:
 *   A {@link FieldEvidence} describing the line as the source.
 */
export function lineEvidence(
  line: TextLine,
  section: DocumentSectionType | null = null,
): FieldEvidence {
  return {
    section,
    lineOrders: [line.order],
    blockIds: line.blocks.map((block) => block.id),
    geometry: { basis: 'source-scale-canonical-px', bounds: line.bounds },
    precision: 'exact',
  }
}

/** Check whether a layout line falls inside the bounding box of a section. */
export function isLineInsideSection(line: TextLine, section: DocumentSection): boolean {
  const centerX = line.bounds.x + line.bounds.width / 2
  const centerY = line.bounds.y + line.bounds.height / 2
  const { x, y, width, height } = section.bounds

  return centerX >= x && centerX <= x + width && centerY >= y && centerY <= y + height
}

/**
 * Run a field extractor, turning a thrown error into a fallback detail.
 *
 * Containing the failure inside a single field keeps an unexpected error from
 * discarding the values of the other fields or from interrupting the document.
 */
export function runOr<T>(extractor: () => T, fallback: T): T {
  try {
    return extractor()
  } catch {
    return fallback
  }
}
