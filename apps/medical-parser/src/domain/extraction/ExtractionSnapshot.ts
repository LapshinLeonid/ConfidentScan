import type {
  DiagnosisExtractionDiagnostics,
  FullNameCleanupDiagnostics,
  MedicalHistoryCleanupDiagnostics,
} from '@/domain/extraction/ExtractionDetails.ts'

/**
 * Medical-domain snapshot of the details of an extraction that took place.
 *
 * A snapshot records how a field was obtained — the recognized signature and
 * its match score, the source fragment, the full-name and medical-history
 * cleanup and the diagnosis candidates with their ICD-10 prefix restoration —
 * without repeating the extracted value and without copying the whole OCR
 * document. It is a domain model: it depends on nothing in the application
 * layer.
 */

/**
 * Identifiers of the fields described by a snapshot.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the fields can also be inspected at runtime.
 */
export const EXTRACTION_FIELD_KEYS = [
  'fullName',
  'inpatientDays',
  'medicalHistory',
  'atrialFibrillationType',
] as const

/** Identifier of a field described by a snapshot. */
export type ExtractionFieldKey = (typeof EXTRACTION_FIELD_KEYS)[number]

/**
 * Snapshot of how a single field of a completed extraction was obtained.
 *
 * The record deliberately carries no field value: the value lives in the
 * {@link FieldResult} of the same field, so a snapshot can never drift from it.
 * `matchScore` is the similarity of the accepted caption match, not a
 * confidence that the value is correct, and a missing signature, source
 * fragment or cleanup detail is reported as `null` rather than guessed.
 */
export interface ExtractionFieldSnapshot {
  /** Identifier of the field. */
  readonly key: ExtractionFieldKey

  /** Known caption that produced the accepted signature match, or `null`. */
  readonly matchedCaption: string | null

  /** Recognized signature the caption was matched against, or `null`. */
  readonly recognizedCaption: string | null

  /**
   * Similarity score of the accepted signature match, or `null`.
   *
   * This is a caption similarity, never a probability that the extracted value
   * is correct.
   */
  readonly matchScore: number | null

  /** Text fragment the value was derived from, or `null` when unavailable. */
  readonly sourceText: string | null

  /**
   * Full-name cleanup detail, present only for the full-name field.
   *
   * `null` for every other field and for a full-name field that produced no
   * cleanup detail.
   */
  readonly fullNameCleanup: FullNameCleanupDiagnostics | null

  /**
   * Medical-history cleanup detail, present only for the medical-history field.
   *
   * `null` for every other field and for a medical-history field that produced
   * no cleanup detail.
   */
  readonly medicalHistoryCleanup: MedicalHistoryCleanupDiagnostics | null

  /**
   * Diagnosis extraction detail, present only for the atrial-fibrillation field.
   *
   * `null` for every other field.
   */
  readonly diagnosis: DiagnosisExtractionDiagnostics | null
}

/**
 * Snapshot of the details of a whole extraction.
 *
 * The fields are kept in the order of {@link EXTRACTION_FIELD_KEYS}, which
 * mirrors the diagnostic field keys. A field whose extraction did not take
 * place carries an all-`null` snapshot rather than being omitted.
 */
export interface ExtractionSnapshot {
  /** Per-field details, in field order. */
  readonly fields: readonly ExtractionFieldSnapshot[]
}
