import type { TextLayoutResult } from '@/application/services/TextLayoutAnalyzer.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { LayoutDiagnostics, LayoutLineBlocks } from '@/domain/diagnostics/index.ts'

/** Assemble the reading-order text from a layout's lines. */
function readingOrderText(lines: readonly TextLine[]): string {
  return lines
    .map((line) => line.text.trim())
    .filter((text) => text.length > 0)
    .join('\n')
}

/** Convert a reconstructed layout into its diagnostic view. */
export function toLayoutDiagnostics(
  layout: TextLayoutResult,
  mode: LayoutMode,
  native: TextLayoutResult | null,
): LayoutDiagnostics {
  const hasNativeHierarchy = native !== null
  const effectiveMode: LayoutMode =
    mode === 'tesseract' && hasNativeHierarchy ? 'tesseract' : 'geometric'

  return {
    mode,
    effectiveMode,
    hasNativeHierarchy,
    nativeLineCount: native?.lines.length ?? 0,
    resultingLineCount: layout.lines.length,
    fallback: mode === 'tesseract' && !hasNativeHierarchy,
    lines: layout.lines,
    paragraphs: layout.paragraphs,
    nativeLines: native?.lines ?? [],
    nativeParagraphs: native?.paragraphs ?? [],
    fallbackReason: layoutFallbackReason(mode, hasNativeHierarchy),
    lineBlocks: layout.lines.map(toLineBlocks),
    readingOrderText: readingOrderText(layout.lines),
    ...(layout.regionSelection ? { regionSelection: layout.regionSelection } : {}),
    ...(layout.decisionTrace ? { decisionTrace: layout.decisionTrace } : {}),
  }
}

/**
 * Build the block membership of a single resulting line.
 *
 * Args:
 *   line: Resulting line whose source blocks are described.
 *
 * Returns:
 *   The {@link LayoutLineBlocks} of the line.
 */
function toLineBlocks(line: TextLine): LayoutLineBlocks {
  return {
    order: line.order,
    blockIds: line.blocks.map((block) => block.id),
    nativeLineId: line.nativeLineId ?? null,
  }
}

/**
 * Describe why the native Tesseract segmentation was not used.
 *
 * The native mode is the default, so a document whose OCR result carries no
 * usable native hierarchy is reconstructed geometrically. Recording the reason
 * makes the transparent fallback visible instead of silently presenting the
 * geometric lines as if they were the native ones. An explicit geometric mode
 * is a deliberate choice and therefore never reported as a fallback.
 *
 * Args:
 *   mode: Layout mode requested for the run.
 *   nativeAvailable: Whether the OCR result carries a usable native hierarchy.
 *
 * Returns:
 *   The human-readable fallback reason, or `null` when no fallback happened.
 */
function layoutFallbackReason(mode: LayoutMode, nativeAvailable: boolean): string | null {
  if (mode !== 'tesseract' || nativeAvailable) {
    return null
  }

  return 'Нативная иерархия Tesseract недоступна, использована геометрическая реконструкция'
}
