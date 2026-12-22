export {
  createUpstreamFailureResult,
  toExtractionValues,
  type ExtractionResult,
} from '@/domain/extraction/ExtractionResult.ts'
export { type ExtractionValues } from '@/domain/extraction/ExtractionValues.ts'
export {
  FIELD_REASON_CODES,
  FIELD_RESULT_STATUSES,
  FIELD_WARNING_CODES,
  ambiguousField,
  extractedField,
  extractorFailureField,
  invalidField,
  isFieldReasonCode,
  isFieldResultStatus,
  isFieldWarningCode,
  notFoundField,
  unsuccessfulField,
  upstreamFailureField,
  type EvidencePrecision,
  type ExtractedFieldResult,
  type FieldEvidence,
  type FieldEvidenceGeometry,
  type FieldReasonCode,
  type FieldResult,
  type FieldResultBase,
  type FieldResultOptions,
  type FieldResultStatus,
  type FieldWarning,
  type FieldWarningCode,
  type NotFoundFieldOptions,
  type NotFoundReasonCode,
  type UnsuccessfulFieldResult,
} from '@/domain/extraction/FieldResult.ts'
export {
  type DiagnosisCodeRestorationDiagnostics,
  type DiagnosisExtractionDiagnostics,
  type DiagnosisExtractionOutcome,
  type FullNameCleanupDiagnostics,
  type MedicalHistoryCleanupDiagnostics,
  type RejectedMedicalHistoryFragment,
  type RemovedFullNameToken,
  type RemovedMedicalHistoryFragment,
} from '@/domain/extraction/ExtractionDetails.ts'
export {
  EXTRACTION_FIELD_KEYS,
  type ExtractionFieldKey,
  type ExtractionFieldSnapshot,
  type ExtractionSnapshot,
} from '@/domain/extraction/ExtractionSnapshot.ts'
export { EXCEL_COLUMNS, type ExcelColumn, type ExcelRow } from '@/domain/extraction/ExcelRow.ts'
