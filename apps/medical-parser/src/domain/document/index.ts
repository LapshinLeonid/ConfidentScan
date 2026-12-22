export type { Document } from '@/domain/document/Document.ts'
export {
  DEFAULT_LAYOUT_MODE,
  LAYOUT_MODES,
  isLayoutMode,
  type LayoutMode,
} from '@/domain/document/LayoutMode.ts'
export {
  DOCUMENT_FIELD_KEYS,
  FIELD_CAPTIONS,
  FIELD_MATCH_THRESHOLD,
  SECTION_CAPTIONS,
  SECTION_MATCH_THRESHOLD,
  captionSimilarity,
  headingCaptionSimilarity,
  isDocumentFieldKey,
  matchCaption,
  matchFieldCaption,
  matchHeadingCaption,
  matchLeadingCaption,
  matchSectionCaption,
  normalizeCaption,
  spacelessCaption,
  spacelessCaptionSimilarity,
  type CaptionMatch,
  type DocumentFieldKey,
} from '@/domain/document/sectionCaptions.ts'
export {
  DOCUMENT_SECTION_TYPES,
  isDocumentSection,
  isDocumentSectionType,
  type DocumentSection,
  type DocumentSectionType,
} from '@/domain/document/DocumentSection.ts'
export {
  isProcessingJob,
  isProcessingJobResult,
  isProcessingJobResultStatus,
  isProcessingJobStatus,
  PROCESSING_JOB_RESULT_STATUSES,
  PROCESSING_JOB_STATUSES,
  summarizeProcessingJob,
  type ProcessingJob,
  type ProcessingJobResult,
  type ProcessingJobResultStatus,
  type ProcessingJobStatus,
  type ProcessingJobSummary,
} from '@/domain/document/ProcessingJob.ts'
export type { ProcessingStatus } from '@/domain/document/ProcessingStatus.ts'
export { isTextBounds, type TextBounds } from '@/domain/document/TextBounds.ts'
export { isTextLine, type TextLine } from '@/domain/document/TextLine.ts'
export { isTextParagraph, type TextParagraph } from '@/domain/document/TextParagraph.ts'
