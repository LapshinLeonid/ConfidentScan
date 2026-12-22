import { sectionMatchInfo } from '@/application/services/diagnostics/SectionDiagnosticsBuilder.ts'
import type { DocumentSection, DocumentSectionType } from '@/domain/document/DocumentSection.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import type {
  ExtractionFieldKey,
  ExtractionFieldSnapshot,
  ExtractionSnapshot,
} from '@/domain/extraction/ExtractionSnapshot.ts'
import type {
  FieldEvidence,
  FieldReasonCode,
  FieldResult,
  FieldWarning,
} from '@/domain/extraction/FieldResult.ts'
import {
  DIAGNOSTIC_FIELD_KEYS,
  type DiagnosticFieldKey,
  type DiagnosticFieldStatus,
  type FieldDiagnostics,
} from '@/domain/diagnostics/index.ts'

/** Section a section-based field is read from, or `null` for layout fields. */
const FIELD_SECTIONS: Readonly<Record<DiagnosticFieldKey, DocumentSectionType | null>> = {
  fullName: 'patientInfo',
  inpatientDays: null,
  medicalHistory: 'medicalHistory',
  atrialFibrillationType: 'diagnosis',
}

/** A field result of either a string or a numeric field. */
type AnyFieldResult = FieldResult<string> | FieldResult<number>

/** Normalized diagnostic outcome of a single field, derived from its result. */
interface FieldOutcome {
  /** Status reported for the field. */
  readonly status: DiagnosticFieldStatus

  /** Extracted value rendered as text, or `null`. */
  readonly value: string | null

  /** Stable reason code of an unsuccessful field, or `null`. */
  readonly reasonCode: FieldReasonCode | null

  /** Human-readable reason of an unsuccessful field, or `null`. */
  readonly missingReason: string | null

  /** Typed warnings carried by the field result. */
  readonly warnings: readonly FieldWarning[]

  /** Source references carried by the field result. */
  readonly evidence: readonly FieldEvidence[]
}

/** Caption information of a field, taken from its snapshot or its section. */
interface CaptionInfo {
  readonly matchedCaption: string | null
  readonly recognizedCaption: string | null
  readonly matchScore: number | null
}

/**
 * Describe the extraction of every target field.
 *
 * The report reads the result and the detail snapshot of the extraction the
 * pipeline actually ran, so building the report never runs an extractor again
 * and can never change the values the export produced. The value, status,
 * reason code, warnings and evidence come from the structured
 * {@link ExtractionResult}, while the source fragment, cleanup and diagnosis
 * details come from the matching {@link ExtractionSnapshot} entry.
 *
 * A document that carries no extraction result reports every field as
 * `unavailable` instead of recomputing it after the fact: the report states
 * honestly that the extraction did not run rather than inventing a value.
 *
 * Args:
 *   result: Structured result of the extraction run, or `null` when the
 *     document carries none.
 *   snapshot: Detail snapshot of the same run, or `null` when the document
 *     carries none.
 *   sections: Sections recognized in the document, used only to describe the
 *     heading match of the section-based fields.
 *
 * Returns:
 *   One {@link FieldDiagnostics} per target field, in report order.
 */
export function buildFieldDiagnostics(
  result: ExtractionResult | null,
  snapshot: ExtractionSnapshot | null,
  sections: readonly DocumentSection[],
): FieldDiagnostics[] {
  const snapshotByKey = new Map<ExtractionFieldKey, ExtractionFieldSnapshot>()
  for (const field of snapshot?.fields ?? []) {
    snapshotByKey.set(field.key, field)
  }

  const medicalHistory = sections.find((candidate) => candidate.type === 'medicalHistory')
  const diagnosis = sections.find((candidate) => candidate.type === 'diagnosis')

  return DIAGNOSTIC_FIELD_KEYS.map((key) => {
    const snapshotField = snapshotByKey.get(key) ?? null
    const outcome = toFieldOutcome(result, key)
    const caption = captionInfo(key, snapshotField, medicalHistory, diagnosis)

    return {
      key,
      value: outcome.value,
      status: outcome.status,
      reasonCode: outcome.reasonCode,
      warnings: outcome.warnings,
      evidence: outcome.evidence,
      sourceSection: FIELD_SECTIONS[key],
      matchedCaption: caption.matchedCaption,
      recognizedCaption: caption.recognizedCaption,
      sourceText: snapshotField?.sourceText ?? null,
      matchScore: caption.matchScore,
      missingReason: outcome.missingReason,
      fullNameCleanup: key === 'fullName' ? (snapshotField?.fullNameCleanup ?? null) : null,
      diagnosis: key === 'atrialFibrillationType' ? (snapshotField?.diagnosis ?? null) : null,
      medicalHistoryCleanup:
        key === 'medicalHistory' ? (snapshotField?.medicalHistoryCleanup ?? null) : null,
    }
  })
}

/**
 * Normalize the structured outcome of one field into the report shape.
 *
 * A missing result yields the honest `unavailable` status with no value and no
 * reason, so a consumer can tell it apart from an extractor that ran and did
 * not accept a value.
 */
function toFieldOutcome(result: ExtractionResult | null, key: DiagnosticFieldKey): FieldOutcome {
  if (result === null) {
    return {
      status: 'unavailable',
      value: null,
      reasonCode: null,
      missingReason: null,
      warnings: [],
      evidence: [],
    }
  }

  const field = fieldResultOf(result, key)
  if (field.status === 'extracted') {
    return {
      status: 'extracted',
      value: String(field.value),
      reasonCode: null,
      missingReason: null,
      warnings: field.warnings,
      evidence: field.evidence,
    }
  }

  return {
    status: field.status,
    value: null,
    reasonCode: field.reasonCode,
    missingReason: field.message,
    warnings: field.warnings,
    evidence: field.evidence,
  }
}

/** Read the structured result of one field by its diagnostic key. */
function fieldResultOf(result: ExtractionResult, key: DiagnosticFieldKey): AnyFieldResult {
  switch (key) {
    case 'fullName':
      return result.fullName
    case 'inpatientDays':
      return result.inpatientDays
    case 'medicalHistory':
      return result.medicalHistory
    case 'atrialFibrillationType':
      return result.atrialFibrillationType
  }
}

/**
 * Resolve the caption information of a field.
 *
 * The full-name and inpatient-days fields read it from their snapshot. The
 * section-based fields describe the heading of the section they were read from
 * through the shared caption matcher, so the report keeps the canonical caption
 * and its score that the previous format carried; when the section is absent
 * the snapshot value is used unchanged.
 */
function captionInfo(
  key: DiagnosticFieldKey,
  snapshotField: ExtractionFieldSnapshot | null,
  medicalHistory: DocumentSection | undefined,
  diagnosis: DocumentSection | undefined,
): CaptionInfo {
  const section =
    key === 'medicalHistory'
      ? medicalHistory
      : key === 'atrialFibrillationType'
        ? diagnosis
        : undefined

  if (section !== undefined) {
    const info = sectionMatchInfo(section)
    return {
      matchedCaption: info.matchedCaption,
      recognizedCaption: section.title,
      matchScore: info.matchScore,
    }
  }

  return {
    matchedCaption: snapshotField?.matchedCaption ?? null,
    recognizedCaption: snapshotField?.recognizedCaption ?? null,
    matchScore: snapshotField?.matchScore ?? null,
  }
}
