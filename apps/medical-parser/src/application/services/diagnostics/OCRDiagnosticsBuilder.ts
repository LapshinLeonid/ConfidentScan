import { analyzeOCRLayout } from '@/application/services/DocumentLayoutService.ts'
import {
  effectiveLayoutBlocks,
  summarizeLineGeometry,
} from '@/application/services/OcrTextGeometryMetrics.ts'
import type { TextLayoutResult } from '@/application/services/TextLayoutAnalyzer.ts'
import type { OCRDiagnostics, SourceTextGeometryDiagnostics } from '@/domain/diagnostics/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'
import type { OCRNativeStructure } from '@confidentscan/ocr-core'

/** Convert an OCR result into its diagnostic view. */
export function toOCRDiagnostics(ocrDocument: OCRDocument): OCRDiagnostics {
  return {
    imageWidth: ocrDocument.imageWidth,
    imageHeight: ocrDocument.imageHeight,
    text: ocrDocument.text,
    blocks: ocrDocument.blocks,
  }
}

/**
 * Measure the recognized source-text geometry of an OCR result.
 *
 * The measurement runs over the ready OCR blocks and the effective blocks of
 * the selected layout, so it costs no extra inference and reads no image. The
 * raw and effective views are summarized separately and never mixed: the raw
 * view describes every OCR block, while the effective view describes the unique
 * source blocks of the resulting layout lines.
 *
 * A native Tesseract hierarchy means the OCR blocks are words, so the
 * line-thickness statistic would describe word thickness instead of line
 * thickness. In that case the metric is reported as unavailable rather than
 * computed from the wrong object. An engine without a native hierarchy (for
 * example PaddleOCR) yields line blocks, which are marked as a non-native
 * line-block proxy.
 *
 * Args:
 *   ocrDocument: OCR result to measure, or `undefined` when recognition did
 *     not run.
 *   layoutResult: Layout of the same OCR result, or `null` when it is
 *     unavailable.
 *
 * Returns:
 *   The {@link SourceTextGeometryDiagnostics} of the document, or `null` when
 *   there is no OCR result to measure.
 */
export function buildSourceTextGeometry(
  ocrDocument: OCRDocument | undefined,
  layoutResult: TextLayoutResult | null,
): SourceTextGeometryDiagnostics | null {
  if (!ocrDocument) {
    return null
  }

  const base = {
    basis: 'source-scale-canonical-px' as const,
    sourceImageWidth: ocrDocument.imageWidth,
    sourceImageHeight: ocrDocument.imageHeight,
  }

  if (hasNativeLines(ocrDocument.nativeStructure)) {
    return {
      ...base,
      kind: 'unavailable',
      unavailableReason: 'native word segmentation',
      raw: null,
      effective: null,
    }
  }

  return {
    ...base,
    kind: 'non-native-line-block-proxy',
    unavailableReason: null,
    raw: summarizeLineGeometry(ocrDocument.blocks),
    effective: layoutResult
      ? summarizeLineGeometry(effectiveLayoutBlocks(layoutResult.lines))
      : null,
  }
}

/**
 * Reconstruct the native Tesseract layout of an OCR result.
 *
 * Returns `null` when the OCR result carries no native hierarchy or that
 * hierarchy has no lines, so a caller can report an empty native section
 * instead of showing the geometric fallback the layout analysis would produce.
 *
 * Args:
 *   ocrDocument: OCR result whose native hierarchy is re-analyzed.
 *
 * Returns:
 *   The native layout, or `null` when it is not available.
 */
export function analyzeNativeLayout(ocrDocument: OCRDocument): TextLayoutResult | null {
  if (!hasNativeLines(ocrDocument.nativeStructure)) {
    return null
  }

  const layout = analyzeOCRLayout(ocrDocument, 'tesseract')
  return layout?.decisionTrace?.flow.source === 'native' ? layout : null
}

/**
 * Check whether a native hierarchy carries at least one line.
 *
 * Args:
 *   structure: Native Tesseract hierarchy to inspect, when present.
 *
 * Returns:
 *   `true` when the hierarchy is present and contains a line.
 */
function hasNativeLines(
  structure: OCRNativeStructure | undefined,
): structure is OCRNativeStructure {
  if (!structure) {
    return false
  }

  return structure.blocks.some((block) =>
    block.paragraphs.some((paragraph) => paragraph.lines.length > 0),
  )
}
