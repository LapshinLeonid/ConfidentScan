import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type {
  DocumentDiagnostics,
  SourceTextGeometryDiagnostics,
  SourceTextGeometrySummary,
} from '@/domain/diagnostics/index.ts'

import { formatBounds, formatOptionalPx } from './DiagnosticsFormatting.ts'

/** Append the OCR stage of a document. */
export function renderOCRStage(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', '[2] OCR RESULT', '')

  if (document.ocr === null) {
    lines.push(`Not available: ${document.errorMessage ?? 'OCR не выполнен'}`)
    return
  }

  lines.push(
    // The bounded small-text contrast probe of the v0.2.7 experiment is retired:
    // the production path spends no additional inference, so the report states
    // the retirement explicitly instead of leaving an empty summary. No
    // alternative text or confidence is recorded.
    'Small-text contrast probe: retired (v0.2.7 experiment)',
    '',
    'Full text:',
    document.ocr.text,
    '',
    // The deskew remap straightens the raster, so the reported coordinates are
    // expressed in that straightened, scale-rescaled raster. `scaleLineToOriginal`
    // only divides by the preprocessing scale; it does not invert the deskew,
    // so the coordinates are not the original photo geometry.
    'Note: block coordinates are expressed in the straightened raster, rescaled by the',
    'preprocessing scale. The deskew is not inverted (scaleLineToOriginal does not undo',
    'deskew), so the coordinates are not the original photo geometry.',
    '',
    'Recognized blocks:',
  )

  if (document.ocr.blocks.length === 0) {
    lines.push('  (нет распознанных блоков)')
  } else {
    document.ocr.blocks.forEach((block, index) => {
      lines.push(
        `Block ${index + 1}:`,
        `  Id: ${block.id}`,
        `  Text: ${block.text}`,
        `  Bounding box: ${block.bounds ? formatBounds(block.bounds) : '—'}`,
        `  Confidence: ${block.confidence ?? '—'}`,
      )
      if (block.rotation) {
        lines.push(
          `  Rotation: ${((block.rotation.angle * 180) / Math.PI).toFixed(2)}°, length=${block.rotation.length}, thickness=${block.rotation.thickness}`,
        )
      } else {
        lines.push('  Rotation: отсутствует')
      }
      if (block.prefixRetry) {
        renderBlockPrefixRetry(block.prefixRetry, lines)
      } else if (block.prefixRetrySkippedReason) {
        lines.push(`  Prefix retry: skipped (${block.prefixRetrySkippedReason})`)
      }
    })
  }

  renderSourceTextGeometry(document.sourceTextGeometry, lines)
}

/**
 * Append the recognized source-text geometry of a document.
 *
 * The section carries numbers only, so it can be parsed by the regression
 * tooling without ever reading recognized text. The raw and effective blocks
 * are reported side by side against the same coordinate basis and the source
 * raster size. A metric that could not be measured is reported as `unavailable`
 * with its reason, never as a row of zeros.
 *
 * Args:
 *   geometry: Geometry diagnostics of the document, or `undefined` when it was
 *     not measured.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderSourceTextGeometry(
  geometry: SourceTextGeometryDiagnostics | undefined,
  lines: string[],
): void {
  lines.push('', 'Source text geometry:')

  if (geometry === undefined) {
    lines.push('  Not measured')
    return
  }

  lines.push(
    `  Basis: ${geometry.basis}`,
    `  Kind: ${geometry.kind}`,
    `  Source image: ${geometry.sourceImageWidth} x ${geometry.sourceImageHeight} px`,
  )

  if (geometry.kind === 'unavailable') {
    lines.push(`  Reason: ${geometry.unavailableReason ?? '—'}`)
  }

  renderSourceTextGeometrySet('Raw', geometry.raw, lines)
  renderSourceTextGeometrySet('Effective', geometry.effective, lines)
}

/**
 * Append one raw or effective geometry set of a document.
 *
 * Args:
 *   label: Human-readable name of the set (`Raw` or `Effective`).
 *   summary: Summary of the set, or `null` when it is unavailable.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderSourceTextGeometrySet(
  label: string,
  summary: SourceTextGeometrySummary | null,
  lines: string[],
): void {
  if (summary === null) {
    lines.push(`  ${label}: unavailable`)
    return
  }

  lines.push(
    `  ${label}:`,
    `    Total blocks: ${summary.totalBlocks}`,
    `    Eligible blocks: ${summary.eligibleCount}`,
    `    Median thickness: ${formatOptionalPx(summary.medianThicknessPx)}`,
    `    P10 thickness: ${formatOptionalPx(summary.p10ThicknessPx)}`,
    `    Median length per character: ${formatOptionalPx(summary.medianLengthPerRecognizedCharacterPx)}`,
    `    Small thickness blocks: ${summary.smallThicknessCount}`,
    `    Valid confidence blocks: ${summary.validConfidenceCount}`,
    `    Median confidence: ${summary.medianConfidence === null ? '—' : summary.medianConfidence.toFixed(3)}`,
  )
}

/**
 * Append the bounded prefix-retry record of one OCR block.
 *
 * The record is nested under the block it belongs to, so the first-pass
 * recognition (the block text and its whole-block confidence) stays untouched
 * and the additional bounded inferences are reported separately. Each crop is
 * tied to the block identifier, carries its original-image geometry and the
 * recognizer input size, and reports the leading-glyph confidence on its own
 * line, so the confidence of a single glyph is never confused with the
 * confidence of the whole block.
 *
 * Args:
 *   evidence: Bounded prefix re-recognition evidence of the block.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderBlockPrefixRetry(evidence: DiagnosisPrefixRetryEvidence, lines: string[]): void {
  lines.push(
    '  Prefix retry (additional bounded inference; the first-pass block text and its',
    '  whole-block confidence above are unchanged):',
    `    Status: ${evidence.status}`,
    `    Reason: ${evidence.reason ?? '—'}`,
    `    First anchor: ${evidence.firstAnchorWord ?? '—'}`,
    `    Second anchor: ${evidence.secondAnchorWord ?? '—'}`,
    `    Confirmed code: ${evidence.confirmedCode ?? '—'}`,
  )

  for (const crop of evidence.crops) {
    const glyphConfidence =
      crop.leadingGlyphConfidence === null ? '—' : crop.leadingGlyphConfidence.toFixed(2)
    lines.push(
      `    Crop ${crop.variant}:`,
      `      Bounds (original px): x=${crop.bounds.x}, y=${crop.bounds.y},` +
        ` width=${crop.bounds.width}, height=${crop.bounds.height}`,
      `      Recognizer input: ${crop.inputWidth} x ${crop.inputHeight}`,
      `      Recognized: ${crop.recognized}`,
      `      Recognized prefix: ${crop.text ?? '—'}`,
      `      Leading glyph confidence: ${glyphConfidence}`,
      `      Reason: ${crop.reason ?? '—'}`,
    )
  }
}
