import {
  analyzeTextLayout,
  type TextLayoutResult,
} from '@/application/services/TextLayoutAnalyzer.ts'
import type { LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { OCRDocument } from '@/domain/ocr/OCRDocument.ts'

/**
 * Reconstructed layouts keyed by the OCR result and the layout mode.
 *
 * The layout of a document is a pure function of its recognized blocks, its
 * native hierarchy and the selected mode, and an OCR result is treated as
 * immutable once it has been produced. Remembering the reconstruction lets the
 * structural analysis and the field extraction share a single pass over the
 * blocks instead of running the layout algorithm twice per document, which
 * matters because the geometric reconstruction is quadratic in the number of
 * blocks. The cache is keyed by the OCR document, so its entries are released
 * together with the recognition result and it never keeps a document alive on
 * its own.
 */
const layoutCache = new WeakMap<OCRDocument, Map<LayoutMode, TextLayoutResult>>()

/**
 * Reconstruct the layout of a document's OCR result with the requested mode.
 *
 * This is the single place where the selected {@link LayoutMode} reaches
 * {@link analyzeTextLayout}, so both the structural analysis and the field
 * extraction always share the same layout input, including the native
 * Tesseract hierarchy when it is present. The result is memoized per OCR
 * document and mode, so the two stages of a run reuse one reconstruction
 * instead of repeating it. A document without an OCR result has no layout.
 *
 * Args:
 *   ocrDocument: Recognized OCR result, when present.
 *   layoutMode: Layout source used to reconstruct the document structure.
 *
 * Returns:
 *   The reconstructed layout, or `null` when the document has no OCR result.
 */
export function analyzeOCRLayout(
  ocrDocument: OCRDocument | undefined,
  layoutMode: LayoutMode,
): TextLayoutResult | null {
  if (!ocrDocument) {
    return null
  }

  const byMode = layoutCache.get(ocrDocument)
  const cached = byMode?.get(layoutMode)
  if (cached) {
    return cached
  }

  const layout = analyzeTextLayout({
    blocks: ocrDocument.blocks,
    mode: layoutMode,
    nativeStructure: ocrDocument.nativeStructure,
    imageWidth: ocrDocument.imageWidth,
    imageHeight: ocrDocument.imageHeight,
    bottomInterfaceBand: ocrDocument.preprocessing?.bottomInterfaceBand?.band,
  })

  if (byMode) {
    byMode.set(layoutMode, layout)
  } else {
    layoutCache.set(ocrDocument, new Map([[layoutMode, layout]]))
  }

  return layout
}

/** Caption flags passed to the extractor by both export and diagnostics. */
export function layoutCandidateOrders(layout: TextLayoutResult | null): ReadonlySet<number> {
  return new Set(
    layout ? [...layout.headings, ...layout.captions].map((candidate) => candidate.order) : [],
  )
}
