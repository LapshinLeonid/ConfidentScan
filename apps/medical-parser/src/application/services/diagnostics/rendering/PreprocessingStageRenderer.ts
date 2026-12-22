import type { BottomInterfaceBandDetection } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { DocumentDiagnostics } from '@/domain/diagnostics/index.ts'
import type { OCRPreprocessingDiagnostics } from '@confidentscan/image-processing'

import { formatBandGains, formatRaster, formatUnknown } from './DiagnosticsFormatting.ts'

/** Append the preprocessing stage of a document. */
export function renderPreprocessingStage(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', '[1] PREPROCESSING', '')

  const preprocessing = document.preprocessing
  if (preprocessing === null) {
    lines.push('Not available')
    return
  }

  lines.push(
    `Applied: ${preprocessing.applied}`,
    `Scale: ${preprocessing.scale}`,
    `Steps: ${preprocessing.steps.length === 0 ? '—' : preprocessing.steps.join(', ')}`,
    `Source raster (decoded input): ${formatRaster(preprocessing.sourceRaster)}`,
    `Analysis raster (deskew): ${formatRaster(preprocessing.analysisRaster)}`,
    `Output raster (OCR input): ${formatRaster(preprocessing.outputRaster)}`,
  )
  renderDeskew(preprocessing.deskew, lines)
  renderBottomInterfaceBand(preprocessing.bottomInterfaceBand, lines)
}

/**
 * Append the bottom-interface-band evidence of a preprocessing run.
 *
 * The band is the raster hint the medical-history cleanup uses to tell an
 * interface fragment apart from clinical text, so the report shows the fitted
 * geometry and the supporting statistics next to the deskew outcome. A run
 * without a recorded detection is reported as `unavailable` and a run that
 * looked for a band and found none as `not-detected`, so a missing band is
 * never mistaken for a skipped detection.
 *
 * Args:
 *   detection: Band detection outcome, or `null`/absent when it was not
 *     recorded.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderBottomInterfaceBand(
  detection: BottomInterfaceBandDetection | null | undefined,
  lines: string[],
): void {
  lines.push('', 'Bottom interface band:')

  if (detection === null || detection === undefined) {
    lines.push('  Status: unavailable', '  Reason: детекция нижней панели интерфейса не записана')
    return
  }

  lines.push(`  Status: ${detection.status}`)

  if (detection.status !== 'detected' || detection.band === null) {
    lines.push(`  Reason: ${detection.reason ?? '—'}`)
    return
  }

  const band = detection.band
  if (band.window) {
    lines.push(
      `  Measurement window: x=${band.window.x}, y=${band.window.y}, width=${band.window.width}, height=${band.window.height}`,
    )
  } else {
    lines.push('  Measurement window: full raster')
  }
  lines.push(
    `  Reason: ${detection.reason ?? '—'}`,
    `  Raster: ${band.rasterWidth} x ${band.rasterHeight}`,
    `  X range: ${band.xFrom}..${band.xTo}`,
    `  Boundary: intercept=${band.intercept.toFixed(6)}, slope=${band.slope.toFixed(6)}` +
      ' (boundaryY(x) = intercept + slope * x)',
    `  Samples: ${band.sampleCount}`,
    `  Residual: median=${band.medianResidual.toFixed(6)}, max=${band.maxResidual.toFixed(6)}`,
    `  Contrast: upperMedian=${band.upperMedian.toFixed(6)}, lowerMedian=${band.lowerMedian.toFixed(6)}`,
  )
}

/**
 * Append the deskew outcome of a preprocessing run.
 *
 * Args:
 *   deskew: Deskew outcome, or `null` when preprocessing did not run.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderDeskew(deskew: OCRPreprocessingDiagnostics['deskew'], lines: string[]): void {
  lines.push('Deskew:')

  if (deskew === null) {
    lines.push('  (предобработка не выполнялась)')
    return
  }

  lines.push(
    `  Applied: ${deskew.applied}`,
    `  Angle: ${deskew.angleDeg.toFixed(2)}°`,
    `  Sharpness gain: ${deskew.sharpnessGain.toFixed(3)} (threshold ${deskew.threshold}, metric v${deskew.metricVersion})`,
  )
  lines.push(
    deskew.model === null
      ? '  Model: —'
      : deskew.model.kind === 'piecewise'
        ? `  Model: intercept=${deskew.model.intercept.toFixed(6)}, slope=${deskew.model.slope.toFixed(6)} (piecewise model; intercept and slope summarize the extreme knots)`
        : `  Model: intercept=${deskew.model.intercept.toFixed(6)}, slope=${deskew.model.slope.toFixed(6)} (linear model)`,
  )
  lines.push(`  Model kind: ${deskew.modelKind}`)
  lines.push(
    deskew.model === null || deskew.model.knots.length === 0
      ? '  Knots: —'
      : `  Knots: ${deskew.model.knots
          .map((knot) => `{y=${knot.y}, skew=${knot.skew.toFixed(6)}}`)
          .join(', ')}`,
  )
  lines.push(
    `  Window width: ${deskew.windowWidth === null ? '—' : `${deskew.windowWidth}`} (source px)`,
    `  Traces: ${formatUnknown(deskew.traceCount)}`,
    `  Inliers: ${formatUnknown(deskew.inlierCount)}`,
    deskew.rowRange === null
      ? '  Row range (traces): —'
      : `  Row range (traces): ${deskew.rowRange.from}..${deskew.rowRange.to}`,
    deskew.scoreRange === null
      ? '  Score range: —'
      : `  Score range: [${deskew.scoreRange.fromInclusive}, ${deskew.scoreRange.toExclusive})`,
    deskew.margin === null ? '  Margin: —' : `  Margin: ${deskew.margin} (source px)`,
    deskew.outsideRasterFraction === null
      ? '  Outside raster: —'
      : `  Outside raster: ${(deskew.outsideRasterFraction * 100).toFixed(2)}%`,
    deskew.bandGains === null
      ? '  Band gains (decision candidate, top/middle/bottom): —'
      : `  Band gains (decision candidate, top/middle/bottom): ${formatBandGains(deskew.bandGains)}`,
    `  Reason: ${deskew.reason ?? '—'}`,
  )
  lines.push('  Candidates:')
  if (deskew.candidates.length === 0) {
    lines.push('    (нет проверенных кандидатов)')
  } else {
    for (const candidate of deskew.candidates) {
      lines.push(
        `    ${candidate.kind}: maxAngle=${candidate.maxAngleDeg.toFixed(2)}° gain=${
          candidate.sharpnessGain === null ? '—' : candidate.sharpnessGain.toFixed(3)
        } best=${candidate.best ?? false} selected=${candidate.selected} bandGains=${formatBandGains(
          candidate.bandGains,
        )} reason=${candidate.reason ?? '—'}`,
      )
    }
  }
}
