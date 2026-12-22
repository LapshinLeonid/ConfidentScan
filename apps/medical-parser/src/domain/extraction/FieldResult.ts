import type { DocumentSectionType } from '@/domain/document/DocumentSection.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'

/**
 * Domain model of the outcome of extracting a single target field.
 *
 * The outcome is a discriminated union over {@link FieldResultStatus}: a field
 * that was extracted carries a real value, while every other status carries
 * `null` together with a stable machine reason code and a human-readable
 * message. Modelling the outcome this way makes the two impossible
 * combinations — an `extracted` field without a value and an unsuccessful field
 * with one — unrepresentable at the type level, so a consumer can never read a
 * value that the extractor did not accept.
 */

/**
 * Statuses a field extraction can end in.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the statuses can also be inspected at runtime.
 */
export const FIELD_RESULT_STATUSES = [
  'extracted',
  'not_found',
  'ambiguous',
  'invalid',
  'error',
] as const

/**
 * Status of a field extraction.
 *
 * - `extracted` — the extractor accepted a value under the active rules.
 * - `not_found` — the extraction ran but produced no acceptable value; this is
 *   not proof that the field is absent from the source document.
 * - `ambiguous` — the extractor recorded a genuinely ambiguous result.
 * - `invalid` — a candidate was found but explicitly rejected by the active
 *   check.
 * - `error` — a technical failure of the field or an extraction that could not
 *   start because a preceding stage failed.
 */
export type FieldResultStatus = (typeof FIELD_RESULT_STATUSES)[number]

/**
 * Stable machine codes of the reason a field was not extracted.
 *
 * The codes are part of the machine contract, so a consumer switches on them
 * instead of parsing the human-readable message. `upstream-stage-failure` is
 * deliberately distinct from `extractor-failure`: a failure of a preceding
 * stage means the extractor never ran, while `extractor-failure` means the
 * field extractor itself threw.
 *
 * The `not_found` status carries several codes so a consumer can tell the
 * concrete cause apart instead of reading a single, overloaded
 * `value-not-found`:
 *
 * - `section-not-found` — the required section is absent from the recognized
 *   structure.
 * - `section-empty` — the section exists but carries no extractable text after
 *   the active normalization.
 * - `caption-not-found` — the field caption was not found.
 * - `value-not-found` — no acceptable value was produced and no more specific
 *   cause applies, including a found caption without a value.
 * - `diagnosis-term-not-found` — the required diagnosis mention is absent from
 *   the found section.
 * - `diagnosis-term-negated` — the extractor recorded a negated mention.
 */
export const FIELD_REASON_CODES = [
  'value-not-found',
  'section-not-found',
  'section-empty',
  'caption-not-found',
  'diagnosis-term-not-found',
  'diagnosis-term-negated',
  'ambiguous-result',
  'invalid-candidate',
  'extractor-failure',
  'upstream-stage-failure',
] as const

/** Stable machine code of the reason a field was not extracted. */
export type FieldReasonCode = (typeof FIELD_REASON_CODES)[number]

/**
 * Stable machine codes of the reason a `not_found` field carries.
 *
 * The set is the subset of {@link FieldReasonCode} that describes an honest
 * miss rather than a rejected candidate, an ambiguous result or a technical
 * failure. `value-not-found` is the general variant kept for a miss whose more
 * specific cause is not established.
 */
export type NotFoundReasonCode =
  | 'value-not-found'
  | 'section-not-found'
  | 'section-empty'
  | 'caption-not-found'
  | 'diagnosis-term-not-found'
  | 'diagnosis-term-negated'

/**
 * Stable machine codes of a warning attached to a field result.
 *
 * Warnings never change the status; they record a property of the evidence that
 * a consumer should not misread, such as a caption match score that is a
 * similarity rather than an extraction confidence, or a source detail that was
 * simply not available.
 */
export const FIELD_WARNING_CODES = [
  'match-score-is-similarity',
  'icd-prefix-not-restored',
  'source-fragment-unavailable',
  'source-geometry-unavailable',
  'ocr-confidence-unavailable',
] as const

/** Stable machine code of a warning attached to a field result. */
export type FieldWarningCode = (typeof FIELD_WARNING_CODES)[number]

/** A typed, human-readable warning attached to a field result. */
export interface FieldWarning {
  /** Stable machine code of the warning. */
  readonly code: FieldWarningCode

  /** Human-readable explanation of the warning. */
  readonly message: string
}

/**
 * How precise the coordinates of a piece of evidence are.
 *
 * `exact` means the coordinates come from a real bounding box of the referenced
 * section, line or block; `approximate` means they are a coarse, still real
 * location; `unavailable` means no geometry was measured and
 * {@link FieldEvidence.geometry} is `null`.
 */
export type EvidencePrecision = 'exact' | 'approximate' | 'unavailable'

/** Coordinates of a piece of evidence in the source image. */
export interface FieldEvidenceGeometry {
  /** Coordinate basis the bounds are expressed in. */
  readonly basis: 'source-scale-canonical-px'

  /** Bounding box of the referenced source element. */
  readonly bounds: TextBounds
}

/**
 * A real reference to the source of a field result.
 *
 * The record names only what actually exists: the section the value was read
 * from, the reading-order positions and identifiers of the source lines and
 * blocks, and, when measured, the coordinates in the source image. Missing
 * information is left empty (`null`/empty arrays) instead of being filled with
 * a guess, and {@link precision} states honestly how exact the geometry is.
 */
export interface FieldEvidence {
  /** Section the value was read from, or `null` for a layout-level field. */
  readonly section: DocumentSectionType | null

  /** Reading-order positions of the source lines, in the order they appear. */
  readonly lineOrders: readonly number[]

  /** Identifiers of the source blocks the value was taken from. */
  readonly blockIds: readonly string[]

  /** Coordinates in the source image, or `null` when none were measured. */
  readonly geometry: FieldEvidenceGeometry | null

  /** How exact {@link geometry} is. */
  readonly precision: EvidencePrecision
}

/** Properties shared by every field result. */
export interface FieldResultBase {
  /** Typed warnings attached to the result. */
  readonly warnings: readonly FieldWarning[]

  /** Real source references backing the result. */
  readonly evidence: readonly FieldEvidence[]
}

/** A field the extractor accepted: it carries a real value. */
export interface ExtractedFieldResult<T> extends FieldResultBase {
  readonly status: 'extracted'

  /** The accepted value. */
  readonly value: T
}

/** A field that was not extracted: it carries no value and a reason instead. */
export interface UnsuccessfulFieldResult extends FieldResultBase {
  readonly status: Exclude<FieldResultStatus, 'extracted'>

  /** Always `null`: an unsuccessful field never carries a value. */
  readonly value: null

  /** Stable machine code of the reason the field was not extracted. */
  readonly reasonCode: FieldReasonCode

  /** Human-readable explanation of the failure. */
  readonly message: string
}

/**
 * Discriminated outcome of extracting one field of type `T`.
 *
 * The union forbids `extracted` with a `null` value and an unsuccessful status
 * with a value: only {@link ExtractedFieldResult} carries a `T`, and only
 * {@link UnsuccessfulFieldResult} carries `null` together with a reason.
 */
export type FieldResult<T> = ExtractedFieldResult<T> | UnsuccessfulFieldResult

/** Optional payload shared by the field-result factories. */
export interface FieldResultOptions {
  /** Warnings to attach; defaults to none. */
  readonly warnings?: readonly FieldWarning[]

  /** Evidence to attach; defaults to none. */
  readonly evidence?: readonly FieldEvidence[]
}

/** Optional payload of {@link notFoundField}, adding the concrete reason. */
export interface NotFoundFieldOptions extends FieldResultOptions {
  /**
   * Concrete machine code of the miss.
   *
   * Defaults to the general `value-not-found`, so a caller that does not know a
   * more specific cause keeps the previous behavior.
   */
  readonly reasonCode?: NotFoundReasonCode
}

/**
 * Build an `extracted` field result.
 *
 * Args:
 *   value: The accepted value.
 *   options: Optional warnings and evidence.
 *
 * Returns:
 *   A fresh {@link ExtractedFieldResult} carrying `value`.
 */
export function extractedField<T>(
  value: T,
  options: FieldResultOptions = {},
): ExtractedFieldResult<T> {
  return {
    status: 'extracted',
    value,
    warnings: [...(options.warnings ?? [])],
    evidence: [...(options.evidence ?? [])],
  }
}

/**
 * Build an unsuccessful field result with an explicit status and reason.
 *
 * The status is constrained to the unsuccessful statuses and the value is
 * always `null`, so a caller cannot attach a value to a failed field.
 *
 * Args:
 *   status: The unsuccessful status.
 *   reasonCode: Stable machine code of the reason.
 *   message: Human-readable explanation.
 *   options: Optional warnings and evidence.
 *
 * Returns:
 *   A fresh {@link UnsuccessfulFieldResult}.
 */
export function unsuccessfulField(
  status: Exclude<FieldResultStatus, 'extracted'>,
  reasonCode: FieldReasonCode,
  message: string,
  options: FieldResultOptions = {},
): UnsuccessfulFieldResult {
  return {
    status,
    value: null,
    reasonCode,
    message,
    warnings: [...(options.warnings ?? [])],
    evidence: [...(options.evidence ?? [])],
  }
}

/**
 * Build a `not_found` field result.
 *
 * The extraction ran but produced no acceptable value, which is not proof that
 * the field is absent from the source document. The concrete reason defaults to
 * the general `value-not-found` and may be narrowed to a specific code through
 * {@link NotFoundFieldOptions.reasonCode}.
 */
export function notFoundField(
  message: string,
  options: NotFoundFieldOptions = {},
): UnsuccessfulFieldResult {
  const { reasonCode = 'value-not-found', warnings, evidence } = options
  return unsuccessfulField('not_found', reasonCode, message, { warnings, evidence })
}

/** Build an `ambiguous` field result: the extractor recorded an ambiguous outcome. */
export function ambiguousField(
  message: string,
  options: FieldResultOptions = {},
): UnsuccessfulFieldResult {
  return unsuccessfulField('ambiguous', 'ambiguous-result', message, options)
}

/** Build an `invalid` field result: a candidate was found but rejected by the active check. */
export function invalidField(
  message: string,
  options: FieldResultOptions = {},
): UnsuccessfulFieldResult {
  return unsuccessfulField('invalid', 'invalid-candidate', message, options)
}

/**
 * Build an `error` field result for a field whose extractor threw.
 *
 * The reason code `extractor-failure` is distinct from the
 * `upstream-stage-failure` of {@link upstreamFailureField}, so a consumer can
 * tell a failure of the field itself from a failure of a preceding stage.
 */
export function extractorFailureField(
  message: string,
  options: FieldResultOptions = {},
): UnsuccessfulFieldResult {
  return unsuccessfulField('error', 'extractor-failure', message, options)
}

/**
 * Build the `error` result of a technical failure that happened before the
 * extraction could start.
 *
 * The factory records no evidence of its own: a preceding stage that failed
 * produced no section, line or block to reference, so the result carries empty
 * evidence instead of a fabricated reference. The reason code
 * `upstream-stage-failure` tells it apart from a thrown field extractor.
 *
 * Args:
 *   message: Human-readable explanation of the failed stage.
 *   options: Optional warnings; evidence is intentionally not accepted.
 *
 * Returns:
 *   A fresh {@link UnsuccessfulFieldResult} with empty evidence.
 */
export function upstreamFailureField(
  message: string,
  options: Pick<FieldResultOptions, 'warnings'> = {},
): UnsuccessfulFieldResult {
  return unsuccessfulField('error', 'upstream-stage-failure', message, {
    warnings: options.warnings,
    evidence: [],
  })
}

/**
 * Check whether a value is a known field result status.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link FIELD_RESULT_STATUSES}.
 */
export function isFieldResultStatus(value: unknown): value is FieldResultStatus {
  return typeof value === 'string' && (FIELD_RESULT_STATUSES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a known field reason code.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link FIELD_REASON_CODES}.
 */
export function isFieldReasonCode(value: unknown): value is FieldReasonCode {
  return typeof value === 'string' && (FIELD_REASON_CODES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a known field warning code.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link FIELD_WARNING_CODES}.
 */
export function isFieldWarningCode(value: unknown): value is FieldWarningCode {
  return typeof value === 'string' && (FIELD_WARNING_CODES as readonly string[]).includes(value)
}
