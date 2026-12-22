import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type {
  DiagnosisExtractionDiagnostics,
  DiagnosticFieldKey,
  DocumentDiagnostics,
  FieldEvidence,
  FullNameCleanupDiagnostics,
  MedicalHistoryCleanupDiagnostics,
} from '@/domain/diagnostics/index.ts'

import { formatBlockIds, formatCoverages, formatScore } from './DiagnosticsFormatting.ts'

/** Russian labels of the four target fields, in report order. */
const FIELD_LABELS: Readonly<Record<DiagnosticFieldKey, string>> = {
  fullName: 'ФИО',
  inpatientDays: 'Количество дней в стационаре',
  medicalHistory: 'История болезни',
  atrialFibrillationType: 'Вид фибрилляции предсердий',
}

/** Append the field stage of a document. */
export function renderFieldStage(document: DocumentDiagnostics, lines: string[]): void {
  lines.push('', '[5] FIELD EXTRACTION')

  for (const field of document.fields) {
    lines.push(
      '',
      `Field: ${FIELD_LABELS[field.key]}`,
      `Value: ${field.value ?? '<не извлечено>'}`,
      `Source section: ${field.sourceSection ?? '—'}`,
      `Status: ${field.status}`,
    )

    if (field.status === 'unavailable') {
      lines.push('Extraction: not performed (no extraction result)')
    }
    if (field.matchedCaption !== null) {
      lines.push(`Matched caption: ${field.matchedCaption}`)
    }
    if (field.recognizedCaption !== null) {
      lines.push(`Recognized caption: ${field.recognizedCaption}`)
    }
    if (field.matchScore !== null) {
      lines.push(`Match score: ${formatScore(field.matchScore)}`)
    }
    if (field.sourceText !== null) {
      lines.push(`Source text: ${field.sourceText}`)
    }
    if (field.reasonCode !== null) {
      lines.push(`Reason code: ${field.reasonCode}`)
    }
    if (field.missingReason !== null) {
      lines.push(`Reason: ${field.missingReason}`)
    }
    for (const warning of field.warnings) {
      lines.push(`Warning (${warning.code}): ${warning.message}`)
    }
    field.evidence.forEach((evidence, index) => {
      renderEvidence(evidence, index, lines)
    })
    if (field.fullNameCleanup !== null) {
      renderFullNameCleanup(field.fullNameCleanup, lines)
    }
    if (field.key === 'medicalHistory') {
      renderMedicalHistoryCleanup(field.medicalHistoryCleanup, lines)
    }
    if (field.diagnosis !== null) {
      renderDiagnosisExtraction(field.diagnosis, field.value, lines)
    }
  }
}

/**
 * Append one piece of source evidence of a field.
 *
 * Only the source location is rendered: the section type, the reading-order
 * positions and identifiers of the source lines and blocks, and the measured
 * bounds when they exist. The evidence carries no recognized text, so it stays
 * safe next to the field-level value the report already prints.
 *
 * Args:
 *   evidence: Source reference to render.
 *   index: Zero-based position of the reference in the field's evidence list.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderEvidence(evidence: FieldEvidence, index: number, lines: string[]): void {
  lines.push(
    `Evidence ${index + 1} (${evidence.precision}):`,
    `  Section: ${evidence.section ?? '—'}`,
    `  Line orders: ${formatLineOrders(evidence.lineOrders)}`,
    `  Block IDs: ${formatBlockIds(evidence.blockIds)}`,
  )

  if (evidence.geometry !== null) {
    const { x, y, width, height } = evidence.geometry.bounds
    lines.push(
      `  Geometry (${evidence.geometry.basis}): x=${x} y=${y} width=${width} height=${height}`,
    )
  }
}

/** Render a list of reading-order positions, or an em dash when empty. */
function formatLineOrders(lineOrders: readonly number[]): string {
  return lineOrders.length === 0 ? '—' : lineOrders.join(', ')
}

/**
 * Append the medical-history tail-cleanup detail of a field.
 *
 * The section text stays in the field-level `Source text`, so this record only
 * explains the tail: every fragment the cleanup dropped is listed with its
 * block identifiers, reading order, geometric evidence and reason, and the
 * final Excel value is restated next to it. A value whose cleanup dropped
 * nothing is reported as `no changes`; when a concrete candidate was inspected
 * and turned down, its reason is listed instead of an unexplained silence.
 *
 * Args:
 *   cleanup: Cleanup detail of the medical-history field.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderMedicalHistoryCleanup(
  cleanup: MedicalHistoryCleanupDiagnostics | null,
  lines: string[],
): void {
  lines.push('Medical history cleanup:')

  if (cleanup === null || cleanup.removedFragments.length === 0) {
    lines.push('  Removed fragments: no changes')

    if (cleanup !== null) {
      for (const rejected of cleanup.rejectedFragments) {
        lines.push(`  Rejected candidate (${rejected.type}): ${rejected.reason}`)
      }
    }
    return
  }

  cleanup.removedFragments.forEach((fragment, index) => {
    lines.push(
      `  Removed fragment ${index + 1} (${fragment.type}):`,
      `    Line order: ${fragment.lineOrder ?? '—'}`,
      `    Block IDs: ${formatBlockIds(fragment.blockIds)}`,
      `    Text: ${fragment.text}`,
      `    Coverage: ${formatCoverages(fragment.coverage)}`,
      `    Confidence: ${fragment.confidence ?? '—'}`,
      `    Gap: ${fragment.gap ?? '—'}`,
      `    Threshold: ${fragment.threshold ?? '—'}`,
      `    Reason: ${fragment.reason}`,
    )
  })

  for (const rejected of cleanup.rejectedFragments) {
    lines.push(`  Rejected candidate (${rejected.type}): ${rejected.reason}`)
  }
}

/**
 * Append the full-name cleanup detail of a field.
 *
 * Args:
 *   cleanup: Cleanup detail to render.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderFullNameCleanup(cleanup: FullNameCleanupDiagnostics, lines: string[]): void {
  lines.push('Full name cleanup:', `  Recognized value: ${cleanup.recognizedValue}`)

  if (cleanup.removedTokens.length === 0) {
    lines.push('  Removed tokens: —')
    return
  }

  for (const removed of cleanup.removedTokens) {
    lines.push(`  Removed token: ${removed.token} (${removed.reason})`)
  }
}

/**
 * Append the diagnosis extraction detail of a field.
 *
 * Args:
 *   diagnosis: Diagnosis extraction detail to render.
 *   value: Final value of the field, after the leading code was normalized.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderDiagnosisExtraction(
  diagnosis: DiagnosisExtractionDiagnostics,
  value: string | null,
  lines: string[],
): void {
  lines.push(
    'Diagnosis extraction:',
    `  Outcome: ${diagnosis.outcome}`,
    `  Merged text: ${diagnosis.mergedText ?? '—'}`,
    `  Candidates: ${diagnosis.candidates.length === 0 ? '—' : diagnosis.candidates.join(' | ')}`,
    `  Selected candidate (raw wording before normalization): ${diagnosis.selectedCandidate ?? '—'}`,
    `  Normalization result: ${value ?? '—'}`,
    `  Code prefix status: ${codePrefixStatus(diagnosis)}`,
  )

  if (diagnosis.codeRestoration === null) {
    return
  }

  if (!diagnosis.codeRestoration.detected) {
    lines.push('  Code prefix: absent')
    return
  }

  if (!diagnosis.codeRestoration.normalized) {
    lines.push(
      '  Code prefix: detected but not restored; the leading ICD-10 code was left as recognized',
      '    (the missing leading letter I was not reconstructed and the Excel value is unchanged)',
    )
    return
  }

  if (diagnosis.codeRestoration.origin === 'ocr-prefix-retry') {
    lines.push(
      '  Code prefix: restored from bounded prefix re-recognition (origin=ocr-prefix-retry)',
    )
    renderPrefixRetryEvidence(diagnosis.codeRestoration.evidence, lines)
    return
  }

  lines.push('  Code prefix: canonical I48.x form')
}

/**
 * Describe the accepted or rejected decision about the leading ICD-10 code.
 *
 * The label walks the same decision the extraction made: a candidate that never
 * opened with a code is `skip`, a damaged prefix that could not be restored is
 * `rejected`, and a restored prefix is `accepted` (with the retry origin called
 * out). This keeps the report from showing a restored value without naming the
 * decision behind it.
 *
 * Args:
 *   diagnosis: Diagnosis extraction detail to describe.
 *
 * Returns:
 *   The human-readable status of the code-prefix decision.
 */
function codePrefixStatus(diagnosis: DiagnosisExtractionDiagnostics): string {
  const restoration = diagnosis.codeRestoration

  if (restoration === null) {
    return 'skip (no candidate was chosen)'
  }

  if (!restoration.detected) {
    return 'skip (the chosen candidate does not open with a code)'
  }

  if (!restoration.normalized) {
    return 'rejected (a damaged code prefix could not be restored)'
  }

  if (restoration.origin === 'ocr-prefix-retry') {
    return 'accepted (restored from bounded prefix re-recognition)'
  }

  return 'accepted (canonical I48.x form)'
}

/**
 * Append the bounded prefix re-recognition evidence of a restored code.
 *
 * Only the two additional crops and their numeric metrics are rendered, so a
 * report distinguishes the first-pass inference from the bounded retry without
 * carrying crops or tensors. The recognized prefix text of each crop is shown
 * next to the crop bounds, the recognizer input shape and the leading-glyph
 * confidence.
 *
 * Args:
 *   evidence: Prefix re-recognition evidence, or `undefined`.
 *   lines: Destination list the rendered lines are appended to.
 */
function renderPrefixRetryEvidence(
  evidence: DiagnosisPrefixRetryEvidence | undefined,
  lines: string[],
): void {
  if (evidence === undefined) {
    return
  }

  lines.push(
    `  Prefix re-recognition: ${evidence.status}` +
      (evidence.reason === null ? '' : ` (${evidence.reason})`),
    `    Retry outcome: ${retryOutcome(evidence.status)}`,
    `    Anchors: first=${evidence.firstAnchorWord ?? '—'}, second=${evidence.secondAnchorWord ?? '—'}`,
    `    Confirmed code: ${evidence.confirmedCode ?? '—'}`,
  )

  for (const crop of evidence.crops) {
    const confidence =
      crop.leadingGlyphConfidence === null ? '—' : crop.leadingGlyphConfidence.toFixed(2)
    lines.push(
      `    Crop ${crop.variant}: box x=${crop.bounds.x} y=${crop.bounds.y}` +
        ` width=${crop.bounds.width} height=${crop.bounds.height}` +
        ` input=${crop.inputWidth}x${crop.inputHeight}` +
        ` leading-glyph-confidence=${confidence}`,
      `      recognized prefix: ${crop.text ?? '—'}` +
        (crop.reason === null ? '' : ` (${crop.reason})`),
    )
  }
}

/**
 * Map a raw prefix-retry status onto the semantic decision it stands for.
 *
 * Args:
 *   status: Raw status of the bounded retry.
 *
 * Returns:
 *   The matching skip / rejected / accepted label.
 */
function retryOutcome(status: DiagnosisPrefixRetryEvidence['status']): string {
  switch (status) {
    case 'confirmed':
      return 'accepted'
    case 'rejected':
      return 'rejected'
    case 'skipped':
      return 'skip'
  }
}
