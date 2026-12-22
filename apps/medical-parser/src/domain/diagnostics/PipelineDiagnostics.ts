/**
 * Technical PaddleOCR pipeline diagnostics re-exported from the OCR core.
 *
 * The report describes an inference run stage by stage with numeric and
 * enumerated data only; it is medical-free and lives in `@confidentscan/ocr-core`
 * together with the rest of the neutral OCR contracts. The application keeps
 * importing it from this stable path.
 */
export {
  PHI_FIELD_NAMES,
  PhiLeakError,
  assertNoPhiFields,
  findPhiFields,
  stripPhiFields,
  type PipelineDictionaryInfo,
  type PipelineDiagnosticsReport,
  type PipelineModelIdentity,
  type PipelineModelRole,
  type PipelineStageDiagnostics,
  type PipelineStageName,
  type RecognitionCrop,
  type RegionGeometry,
  type TensorStatistics,
} from '@confidentscan/ocr-core'
