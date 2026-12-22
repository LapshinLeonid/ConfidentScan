import type { ExtractionValues } from '@/domain/extraction/ExtractionValues.ts'
import { upstreamFailureField, type FieldResult } from '@/domain/extraction/FieldResult.ts'

/**
 * Structured aggregate of the four target fields of a discharge.
 *
 * Every field carries its own {@link FieldResult}, so the outcome of each
 * extraction — including the reason a value was not produced — is preserved
 * instead of being collapsed into a single `null`. The aggregate is the
 * pipeline's single, immutable per-document result: the document and its
 * processing-job result reference the very same value, and the flat
 * {@link ExtractionValues} representation is only ever derived from it through
 * {@link toExtractionValues} at the export and machine-report boundaries.
 */
export interface ExtractionResult {
  /** Outcome of the full-name extraction. */
  readonly fullName: FieldResult<string>

  /** Outcome of the medical-history extraction. */
  readonly medicalHistory: FieldResult<string>

  /** Outcome of the inpatient-days extraction. */
  readonly inpatientDays: FieldResult<number>

  /** Outcome of the atrial-fibrillation extraction. */
  readonly atrialFibrillationType: FieldResult<string>
}

/**
 * Project a structured result onto the flat scalar/null representation.
 *
 * The projection is pure and total: an `extracted` field contributes its value
 * verbatim — including a real numeric `0` — while every unsuccessful field
 * contributes `null`. The reason codes, warnings and evidence of the structured
 * model are dropped here on purpose, because the flat representation has no
 * place for them.
 *
 * Args:
 *   result: The structured extraction result to project.
 *
 * Returns:
 *   The {@link ExtractionValues} with one value per field.
 */
export function toExtractionValues(result: ExtractionResult): ExtractionValues {
  return {
    fullName: fieldValue(result.fullName),
    medicalHistory: fieldValue(result.medicalHistory),
    inpatientDays: fieldValue(result.inpatientDays),
    atrialFibrillationType: fieldValue(result.atrialFibrillationType),
  }
}

/**
 * Build the typed technical result of a document whose pipeline stopped before
 * the field extraction could run.
 *
 * The result is used when OCR or the structural analysis failed: every field
 * carries an `error` outcome with the `upstream-stage-failure` reason and the
 * message of the stage that failed, so a consumer can tell a technical failure
 * apart from an honest "not found" instead of receiving four indistinguishable
 * `not_found` fields. A document that has not been processed at all carries no
 * result, so this factory is only used for a document whose run actually
 * reached the stage that failed.
 *
 * Args:
 *   message: Human-readable explanation of the failed stage.
 *
 * Returns:
 *   A fresh {@link ExtractionResult} with every field an upstream failure.
 */
export function createUpstreamFailureResult(message: string): ExtractionResult {
  return {
    fullName: upstreamFailureField(message),
    medicalHistory: upstreamFailureField(message),
    inpatientDays: upstreamFailureField(message),
    atrialFibrillationType: upstreamFailureField(message),
  }
}

/** Read the value of a field result, or `null` when the field was not extracted. */
function fieldValue<T>(field: FieldResult<T>): T | null {
  return field.status === 'extracted' ? field.value : null
}
