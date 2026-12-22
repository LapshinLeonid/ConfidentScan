import { analyzeOCRLayout } from '@/application/services/DocumentLayoutService.ts'
import { buildFieldDiagnostics } from '@/application/services/diagnostics/FieldDiagnosticsBuilder.ts'
import { toLayoutDiagnostics } from '@/application/services/diagnostics/LayoutDiagnosticsBuilder.ts'
import {
  analyzeNativeLayout,
  buildSourceTextGeometry,
  toOCRDiagnostics,
} from '@/application/services/diagnostics/OCRDiagnosticsBuilder.ts'
import { buildSectionDiagnostics } from '@/application/services/diagnostics/SectionDiagnosticsBuilder.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'
import type { DocumentDiagnostics } from '@/domain/diagnostics/index.ts'

/**
 * Build the diagnostics of a single document.
 *
 * Args:
 *   document: Document whose OCR result and sections are described.
 *   result: Aggregated result of the document, when present.
 *   layoutMode: Layout source selected for the run, applied to the final
 *     structure handed to the analyzer.
 *
 * Returns:
 *   The {@link DocumentDiagnostics} of the document.
 */
export function buildDocumentDiagnostics(
  document: Document,
  result: ProcessingJobResult | undefined,
  layoutMode: LayoutMode,
): DocumentDiagnostics {
  const failed = result?.status === 'failed' || document.status === 'failed'
  const errorMessage =
    result?.errorMessage ?? document.processingError ?? document.ocrError?.message ?? null

  const ocr = document.ocrDocument ? toOCRDiagnostics(document.ocrDocument) : null
  const layoutResult = analyzeOCRLayout(document.ocrDocument, layoutMode)
  // The native structure is re-analyzed on the same OCR result without running
  // OCR again, so a report can compare the two sources side by side. It is
  // omitted (rather than replaced by the geometric fallback) when the OCR
  // result carries no usable native hierarchy.
  const nativeLayoutResult = document.ocrDocument ? analyzeNativeLayout(document.ocrDocument) : null
  const layout = layoutResult
    ? toLayoutDiagnostics(layoutResult, layoutMode, nativeLayoutResult)
    : null
  const sourceTextGeometry = buildSourceTextGeometry(document.ocrDocument, layoutResult)
  const sections = document.sections ?? []
  // The report reads the result and the detail snapshot of the extraction the
  // pipeline already ran, so the extractors are never invoked again and the
  // described values can never drift from the export. The result and its
  // snapshot are taken from a single source: when the current run left a
  // processing-job result, that record is authoritative and a missing snapshot
  // is reported as such rather than being filled from a snapshot the document
  // may still carry from an earlier run. Only when there is no result record at
  // all is the consistent pair stored on the document used.
  const [extractionResult, extractionSnapshot] =
    result !== undefined
      ? [result.extractionResult ?? null, result.extractionSnapshot ?? null]
      : [document.extractionResult ?? null, document.extractionSnapshot ?? null]

  return {
    documentId: document.id,
    fileName: document.image.name,
    status: failed ? 'failed' : 'completed',
    errorMessage: failed ? errorMessage : null,
    preprocessing: document.ocrDocument?.preprocessing ?? null,
    ocr,
    layout,
    ...(sourceTextGeometry ? { sourceTextGeometry } : {}),
    sections: buildSectionDiagnostics(sections, layoutResult?.lines ?? []),
    fields: buildFieldDiagnostics(extractionResult, extractionSnapshot, sections),
  }
}
