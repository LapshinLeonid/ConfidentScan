import type { DocumentDiagnostics } from '@/domain/diagnostics/index.ts'

import { formatBlockIds, formatBounds, formatNumber } from './DiagnosticsFormatting.ts'

/** Append the layout stage of a document. */
export function renderLayoutStage(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', '[3] LAYOUT ANALYSIS', '')

  if (document.layout === null) {
    lines.push('Not available')
    return
  }

  const layout = document.layout

  lines.push(
    `Mode: ${layout.mode}`,
    `Effective mode: ${layout.effectiveMode}`,
    `Native hierarchy: ${layout.hasNativeHierarchy ? 'available' : 'unavailable'}`,
    `Native lines: ${layout.nativeLineCount}`,
    `Resulting lines: ${layout.resultingLineCount}`,
    `Fallback: ${layout.fallback}`,
  )
  if (layout.fallbackReason !== null) {
    lines.push(`Fallback reason: ${layout.fallbackReason}`)
  }

  if (layout.regionSelection) {
    const { column, sidebarReason, bottomPanelReason } = layout.regionSelection
    lines.push(
      `Region selection: sidebar=${layout.regionSelection.sidebar}, bottomPanel=${layout.regionSelection.bottomPanel}`,
      `  Sidebar reason: ${sidebarReason}`,
      `  Bottom panel reason: ${bottomPanelReason}`,
      `  Column: source=${column.source}, xRef=${formatNumber(column.xRef)}, H=${formatNumber(column.nominalHeight)}, support=${column.supportingLongBlocks}/${column.longBlocks} (ratio=${formatNumber(column.supportRatio)})`,
      ...layout.regionSelection.excluded.map(
        (entry) => `  Excluded block: ${entry.blockId} (${entry.reason})`,
      ),
    )
  }

  if (layout.decisionTrace) {
    const trace = layout.decisionTrace
    lines.push(
      `Blocks: raw=${trace.rawBlockCount}, located=${trace.locatedBlockCount}, effective=${trace.effectiveBlockCount}`,
      `Bottom boundary source: ${trace.bottomBoundarySource}`,
      `Ordering: ${trace.flow.source} (${trace.flow.reason}), xRef=${formatNumber(trace.flow.xRef)}, H=${formatNumber(trace.nominalHeight)}, support=${trace.flow.supportingLines}/${trace.flow.rotatedLines}`,
      ...trace.rejectedBlocks.map(
        (entry) => `  Rejected block: ${entry.blockId} (${entry.reason})`,
      ),
      `Separated comparisons: ${trace.separatedPairs.length} (omitted: ${trace.omittedSeparatedPairs})`,
    )
    if (trace.flow.scope) {
      lines.push(`Ordering scope: ${trace.flow.scope}`)
    }
    if (trace.flow.globalRejection) {
      const global = trace.flow.globalRejection
      lines.push(
        `  Global rejection: ${global.reason}, xRef=${formatNumber(global.xRef)}, support=${global.supportingLines}/${global.rotatedLines}`,
      )
    }
    if (trace.flow.bodyReplay) {
      const replay = trace.flow.bodyReplay
      lines.push(
        `  Body replay: accepted=${replay.accepted} (${replay.reason}), xRef=${formatNumber(replay.xRef)}, H=${formatNumber(replay.nominalHeight)}, boundary=${formatNumber(replay.boundary)}, support=${replay.supportingLines}/${replay.rotatedLines}, anchors=${replay.anchorCount} [${replay.anchorBlockIds.join(', ')}], prefix=${replay.prefixLineCount}, body=${replay.bodyLineCount}`,
      )
    }
    for (const pair of trace.separatedPairs) {
      lines.push(
        `  Separated ${pair.blockId} / [${pair.draftBlockIds.join(', ')}]: ${pair.reason}`,
        `    Candidate: ${formatBounds(pair.blockBounds)}; draft: ${formatBounds(pair.draftBounds)}`,
        `    Centers: ${formatNumber(pair.blockCenterY)} / ${formatNumber(pair.draftCenterY)}; vertical limit=${formatNumber(pair.verticalLimit)}; gap=${formatNumber(pair.horizontalGap)}; horizontal limit=${formatNumber(pair.horizontalLimit)}`,
      )
    }
  }

  lines.push('', 'Resulting lines (fed to the structure analyzer):')
  if (layout.lines.length === 0) {
    lines.push('  (нет строк)')
  } else {
    layout.lines.forEach((line, index) => {
      const membership = layout.lineBlocks[index]
      lines.push(
        `Line ${index + 1} (order ${line.order}): ${line.text}`,
        `  Bounding box: ${formatBounds(line.bounds)}`,
        `  Source blocks: ${formatBlockIds(membership?.blockIds ?? [])}`,
      )
      if (membership?.nativeLineId != null) {
        lines.push(`  Native line: ${membership.nativeLineId}`)
      }
    })
  }

  lines.push('', 'Resulting paragraphs (fed to the structure analyzer):')
  if (layout.paragraphs.length === 0) {
    lines.push('  (нет абзацев)')
  } else {
    layout.paragraphs.forEach((paragraph, index) => {
      lines.push(
        `Paragraph ${index + 1} (order ${paragraph.order}): ${paragraph.text}`,
        `  Bounding box: ${formatBounds(paragraph.bounds)}`,
      )
    })
  }

  lines.push('', 'Reading order text:', layout.readingOrderText)

  lines.push('', 'Native Tesseract lines:')
  if (layout.nativeLines.length === 0) {
    lines.push('  (нативная структура недоступна)')
  } else {
    layout.nativeLines.forEach((line, index) => {
      lines.push(
        `Native line ${index + 1} (order ${line.order}): ${line.text}`,
        `  Bounding box: ${formatBounds(line.bounds)}`,
        `  Source blocks: ${formatBlockIds(line.blocks.map((block) => block.id))}`,
      )
    })
  }

  lines.push('', 'Native Tesseract paragraphs:')
  if (layout.nativeParagraphs.length === 0) {
    lines.push('  (нативная структура недоступна)')
  } else {
    layout.nativeParagraphs.forEach((paragraph, index) => {
      lines.push(
        `Native paragraph ${index + 1} (order ${paragraph.order}): ${paragraph.text}`,
        `  Bounding box: ${formatBounds(paragraph.bounds)}`,
      )
    })
  }
}
