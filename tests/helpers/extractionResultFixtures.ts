import type { TargetExtractionDetail } from '@/application/services/FieldExtractionService.ts'
import { extractedField, notFoundField } from '@/domain/extraction/FieldResult.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import type { ExtractionValues } from '@/domain/extraction/ExtractionValues.ts'
import {
  EXTRACTION_FIELD_KEYS,
  type ExtractionSnapshot,
} from '@/domain/extraction/ExtractionSnapshot.ts'

/** Flat projection of a synthetic extraction result with every field empty. */
export const EMPTY_EXTRACTION_VALUES: ExtractionValues = {
  fullName: null,
  medicalHistory: null,
  inpatientDays: null,
  atrialFibrillationType: null,
}

/**
 * Build a flat {@link ExtractionValues} projection with the given overrides.
 *
 * The helper is the compact test fixture for the historical scalar shape used
 * at the Excel and machine-report boundaries. A missing override is `null`,
 * which stands for "not extracted".
 *
 * Args:
 *   overrides: Field values to override.
 *
 * Returns:
 *   A fresh {@link ExtractionValues}.
 */
export function makeExtractionValues(overrides: Partial<ExtractionValues> = {}): ExtractionValues {
  return { ...EMPTY_EXTRACTION_VALUES, ...overrides }
}

/**
 * Build a structured {@link ExtractionResult} from flat scalar overrides.
 *
 * The helper is the single compact test builder for synthetic results: a
 * non-`null` override becomes an `extracted` field carrying that value (a real
 * `0` included), while a missing or `null` override becomes a `not_found`
 * field. It never guesses a status in production code — it exists only so a
 * test can express a synthetic result without copying the whole field-result
 * structure by hand.
 *
 * Args:
 *   overrides: Field values to override.
 *
 * Returns:
 *   A fresh {@link ExtractionResult}.
 */
export function makeExtractionResult(overrides: Partial<ExtractionValues> = {}): ExtractionResult {
  const values = makeExtractionValues(overrides)
  return {
    fullName: field(values.fullName, 'ФИО не найдено'),
    medicalHistory: field(values.medicalHistory, 'История болезни не найдена'),
    inpatientDays: field(values.inpatientDays, 'Количество дней не найдено'),
    atrialFibrillationType: field(values.atrialFibrillationType, 'Вид фибрилляции не найден'),
  }
}

/**
 * Build an all-null detail snapshot of an extraction.
 *
 * The helper is the compact test fixture for the detail side of the extraction
 * contract: every field carries an empty snapshot entry, so a test that only
 * cares about the structured result can still pair it with a well-formed
 * snapshot.
 *
 * Returns:
 *   A fresh {@link ExtractionSnapshot} with one all-`null` entry per field.
 */
export function emptyExtractionSnapshot(): ExtractionSnapshot {
  return {
    fields: EXTRACTION_FIELD_KEYS.map((key) => ({
      key,
      matchedCaption: null,
      recognizedCaption: null,
      matchScore: null,
      sourceText: null,
      fullNameCleanup: null,
      medicalHistoryCleanup: null,
      diagnosis: null,
    })),
  }
}

/** A target-extraction detail with every field not found and an empty snapshot. */
export const EMPTY_EXTRACTION_DETAIL: TargetExtractionDetail = {
  result: makeExtractionResult(),
  snapshot: emptyExtractionSnapshot(),
}

/** Build one field result from a scalar value, or `not_found` for `null`. */
function field<T>(value: T | null, message: string) {
  return value === null ? notFoundField(message) : extractedField(value)
}
