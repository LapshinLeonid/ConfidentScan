import type { DiagnosticsReport, DocumentDiagnostics } from '@/domain/diagnostics/index.ts'

import { renderFieldStage } from './FieldStageRenderer.ts'
import { renderLayoutStage } from './LayoutStageRenderer.ts'
import { renderOCRStage } from './OCRStageRenderer.ts'
import { renderPreprocessingStage } from './PreprocessingStageRenderer.ts'
import { renderSectionStage } from './SectionStageRenderer.ts'

/**
 * Render a diagnostic report as human-readable text.
 *
 * The renderer receives a ready {@link DiagnosticsReport} and nothing else: it
 * never reads a job, an OCR engine, a layout analyzer or a field extractor, so
 * the text of a report depends only on the report it is given. The header,
 * document order, section order, separators, indentation, rounding and line
 * breaks are reproduced exactly.
 *
 * Args:
 *   report: Report to render.
 *
 * Returns:
 *   The UTF-8 text of the report.
 */
export function renderReport(report: DiagnosticsReport): string {
  const lines: string[] = [
    'OCR DIAGNOSTICS',
    `Application version: ${report.applicationVersion}`,
    `Commit: ${report.applicationCommit}`,
    `Processing date: ${report.processingDate}`,
    `Preprocessing: ${report.preprocessingEnabled ? 'enabled' : 'disabled'}`,
  ]

  for (const document of report.documents) {
    lines.push('', banner(), `FILE: ${document.fileName}`, banner())
    renderDocument(document, lines)
  }

  return `${lines.join('\n')}\n`
}

/** Build the separator banner used between report sections. */
function banner(): string {
  return '='.repeat(50)
}

/** Append the diagnostic stages of a single document. */
function renderDocument(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', `Status: ${document.status}`)
  if (document.errorMessage !== null) {
    lines.push(`Error: ${document.errorMessage}`)
  }

  renderPreprocessingStage(document, lines)
  renderOCRStage(document, lines)
  renderLayoutStage(document, lines)
  renderSectionStage(document, lines)
  renderFieldStage(document, lines)
}
