import type { DocumentDiagnostics } from '@/domain/diagnostics/index.ts'

import { formatBlockIds, formatBounds, formatScore } from './DiagnosticsFormatting.ts'

/** Append the section stage of a document. */
export function renderSectionStage(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', '[4] DOCUMENT SECTIONS')

  for (const section of document.sections) {
    lines.push('', `Section: ${section.type}`, `Found: ${section.found}`)

    if (!section.found) {
      if (section.bestScore !== null) {
        lines.push(`Best score: ${formatScore(section.bestScore)}`)
      }
      continue
    }

    lines.push(`Title: ${section.title ?? '—'}`)
    lines.push(
      `Heading block IDs: ${section.provenance ? formatBlockIds(section.provenance.headingBlockIds) : 'unavailable'}`,
      `First body block IDs: ${section.provenance ? formatBlockIds(section.provenance.bodyBlockIds.slice(0, 8)) : 'unavailable'}`,
    )
    if (section.matchedCaption !== null) {
      lines.push(
        `Matched caption: ${section.matchedCaption} (score ${formatScore(section.matchScore)})`,
      )
    }
    if (section.bounds !== null) {
      lines.push(`Bounding box: ${formatBounds(section.bounds)}`)
    }
    lines.push('Text:', section.text)
  }
}
