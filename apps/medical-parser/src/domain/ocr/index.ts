/**
 * Medical OCR domain barrel.
 *
 * The neutral OCR contracts (the recognized document, the engine port, the
 * native hierarchy, the error and progress contracts, the additional
 * recognition contracts and the engine registry) live in `@confidentscan/ocr-core` and
 * are imported from there directly. This barrel only exposes the medical
 * extensions that the discharge parser owns: the medical document and block
 * aliases, the diagnosis-prefix retry policy and strategy, the medical
 * preprocessing diagnostics and the medical OCR error messages.
 */

export type {
  MedicalOCRDocument,
  MedicalTextBlock,
  OCRDocument,
  TextBlock,
} from '@/domain/ocr/OCRDocument.ts'
export {
  DIAGNOSIS_PREFIX_LABEL,
  ICD_CODE_LEADING_GLYPHS,
  PREFIX_RETRY_FIRST_WORD_MARGIN,
  PREFIX_RETRY_MIN_LEADING_GLYPH_CONFIDENCE,
  PREFIX_RETRY_SECOND_WORD_MARGIN,
  assessDiagnosisPrefixRetry,
  planDiagnosisPrefixRetry,
  isDiagnosisPrefixRetryCandidate,
  prefixLeadingGlyphOffset,
  type DiagnosisPrefixRetryAlignmentStep,
  type DiagnosisPrefixRetryAssessment,
  type DiagnosisPrefixRetryCrop,
  type DiagnosisPrefixRetryCropPlan,
  type DiagnosisPrefixRetryDecision,
  type DiagnosisPrefixRetryEvidence,
  type DiagnosisPrefixRetryGeometry,
  type DiagnosisPrefixRetryPlan,
  type DiagnosisPrefixRetryPlanningInput,
  type DiagnosisPrefixRetryStatus,
  type DiagnosisPrefixRetryVariant,
} from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
export {
  createDiagnosisPrefixRetryStrategy,
  isMedicalPrefixRetryEnrichment,
  type MedicalPrefixRetryEnrichment,
} from '@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'
export type { MedicalPreprocessingDiagnostics } from '@/domain/ocr/OCRPreprocessing.ts'
export { OCR_ERROR_MESSAGES, describeOCRError } from '@/domain/ocr/OCRErrorMessage.ts'
