import {
  describeAtrialFibrillationExtraction,
  type AtrialFibrillationExtractionDetail,
} from '@/application/services/AtrialFibrillationExtractor.ts'
import {
  describeFullNameExtraction,
  extractFullName,
  extractPatientFullName,
} from '@/application/services/FullNameExtractor.ts'
import {
  PATIENT_INFO_SECTION,
  failedExtraction,
  runOr,
  type FieldCaptionMatchOptions,
  type FieldExtractionDetail,
} from '@/application/services/FieldExtractionShared.ts'
import {
  describeInpatientDays,
  type InpatientDaysExtractionDetail,
} from '@/application/services/InpatientDaysExtractor.ts'
import {
  describeMedicalHistoryExtraction,
  extractMedicalHistory,
} from '@/application/services/MedicalHistoryExtractor.ts'
import type { BottomInterfaceBand } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import {
  ambiguousField,
  extractedField,
  extractorFailureField,
  invalidField,
  notFoundField,
  upstreamFailureField,
  type FieldReasonCode,
  type FieldResult,
  type NotFoundReasonCode,
} from '@/domain/extraction/index.ts'
import type {
  ExtractionFieldSnapshot,
  ExtractionSnapshot,
} from '@/domain/extraction/ExtractionSnapshot.ts'

export { extractFullName, extractPatientFullName, describeFullNameExtraction }
export { extractMedicalHistory, describeMedicalHistoryExtraction }
export type { RemovedFullNameToken } from '@/domain/diagnostics/DiagnosticReport.ts'
export type {
  FieldCaptionMatchOptions,
  FieldExtractionDetail,
} from '@/application/services/FieldExtractionShared.ts'

/** Options that tune the whole target-field extraction. */
export interface TargetExtractionOptions extends FieldCaptionMatchOptions {
  /**
   * Reading-order positions of the layout lines flagged as heading or caption
   * candidates.
   *
   * Forwarded to the inpatient-days extractor so that only those lines may be
   * matched with the relaxed threshold. When omitted no line is relaxed.
   */
  readonly captionOrders?: ReadonlySet<number>

  /**
   * Raster evidence of a dark interface panel along the bottom of the image.
   *
   * Forwarded to the medical-history extractor so a clock line or a detached
   * right-edge run that sits on the panel can be removed. When omitted (or
   * `null`) the medical-history value is produced exactly as before, so a
   * caller without the preprocessing metadata keeps the previous results.
   */
  readonly bottomInterfaceBand?: BottomInterfaceBand | null
}

/**
 * Assemble the four target fields of a document into an extraction result.
 *
 * Each field is read by its dedicated extractor from the data produced by the
 * earlier pipeline stages: the full name, the medical history and the atrial
 * fibrillation wording come from the recognized sections, while the inpatient
 * days come from the reconstructed layout lines. The result always carries the
 * four fields, so a missing or ambiguous value is reported as an unsuccessful
 * {@link FieldResult} with its reason rather than omitted, and never stops the
 * caller from continuing.
 *
 * A field whose extractor throws is isolated: only that field becomes an
 * `error` result, while the values already extracted for the other fields are
 * kept. The function itself therefore never throws and never invents a value.
 *
 * Args:
 *   sections: Sections recognized by the structural analysis.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   An {@link ExtractionResult} with the typed outcome of every field.
 */
export function extractTargetFields(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[],
  options: TargetExtractionOptions = {},
): ExtractionResult {
  return describeTargetFields(sections, lines, options).result
}

/**
 * Detailed extraction of the four target fields.
 *
 * The record pairs the assembled structured {@link ExtractionResult} with the
 * domain {@link ExtractionSnapshot} of the same run, so a diagnostic report can
 * describe how each value was obtained from the very same run that produced the
 * export values. Sharing one extraction path keeps the report from drifting away
 * from the pipeline. The result and the snapshot come from a single run, and the
 * flat representation the export needs is only derived from the structured
 * result at the boundary instead of being stored next to it.
 */
export interface TargetExtractionDetail {
  /**
   * Structured outcome of every field.
   *
   * This is the single, immutable per-document result: the export stage and the
   * machine reports derive their flat values from it with `toExtractionValues`,
   * so no second, independently stored set of scalar values can drift from the
   * typed outcome.
   */
  readonly result: ExtractionResult

  /** Details of how every field was obtained by the same extraction run. */
  readonly snapshot: ExtractionSnapshot
}

/**
 * Extract the four target fields together with the detail of each extraction.
 *
 * The function is the single extraction path of the pipeline: it applies the
 * same extractors and the same options as {@link extractTargetFields} and
 * reports the value, the matched caption, the source fragment and the reason
 * for a missing value for every field. A field whose extractor throws is
 * isolated, so an unexpected error only turns that field into `null` while the
 * other fields are kept.
 *
 * Args:
 *   sections: Sections recognized by the structural analysis.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   A {@link TargetExtractionDetail} with the assembled result and the snapshot
 *   of the same run.
 */
export function describeTargetFields(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[],
  options: TargetExtractionOptions = {},
): TargetExtractionDetail {
  const patientInfo = sections.find((candidate) => candidate.type === PATIENT_INFO_SECTION)

  const fullName = runOr(
    () =>
      describeFullNameExtraction(
        patientInfo,
        {
          headingMatchRelaxation: options.headingMatchRelaxation,
        },
        lines,
      ),
    failedExtraction('Не удалось извлечь ФИО'),
  )
  const inpatientDays = runOr(
    () =>
      describeInpatientDays(lines, {
        headingMatchRelaxation: options.headingMatchRelaxation,
        captionOrders: options.captionOrders,
      }),
    failedInpatientDays(),
  )
  const medicalHistory = runOr(
    () => describeMedicalHistoryExtraction(sections, lines, options.bottomInterfaceBand ?? null),
    failedExtraction('Не удалось извлечь историю болезни'),
  )
  const atrialFibrillationType = runOr(
    () => describeAtrialFibrillationExtraction(sections, lines),
    failedAtrialFibrillation(),
  )

  const result: ExtractionResult = {
    fullName: toTextFieldResult(fullName),
    medicalHistory: toTextFieldResult(medicalHistory),
    inpatientDays: toInpatientDaysFieldResult(inpatientDays),
    atrialFibrillationType: toAtrialFibrillationFieldResult(atrialFibrillationType),
  }

  return {
    result,
    snapshot: buildSnapshot(fullName, inpatientDays, medicalHistory, atrialFibrillationType),
  }
}

/** Build an error inpatient-days detail for a throwing extractor. */
function failedInpatientDays(): InpatientDaysExtractionDetail {
  return {
    value: null,
    matchedCaption: null,
    recognizedCaption: null,
    matchScore: null,
    sourceText: null,
    missingReason: 'Не удалось извлечь количество дней в стационаре',
    reasonCode: 'extractor-failure',
    warnings: [],
    evidence: [],
    captionFound: false,
    sourceLine: null,
    rejectedCandidate: null,
  }
}

/** Build an error atrial-fibrillation detail for a throwing extractor. */
function failedAtrialFibrillation(): AtrialFibrillationExtractionDetail {
  return {
    outcome: 'error',
    value: null,
    sourceText: null,
    missingReason: 'Не удалось извлечь вид фибрилляции предсердий',
    mergedText: null,
    candidates: [],
    selectedCandidate: null,
    codeRestoration: null,
    warnings: [],
    evidence: [],
  }
}

/**
 * Build the structured outcome of a string field from its detail.
 *
 * The status is derived from the machine reason the extractor recorded, so an
 * ordinary miss stays `not_found` while an explicitly rejected candidate
 * becomes `invalid` and a thrown extractor becomes `error`. An extracted value
 * always wins, and its warnings and evidence are carried over verbatim.
 */
function toTextFieldResult(detail: FieldExtractionDetail): FieldResult<string> {
  if (detail.value !== null) {
    return extractedField(detail.value, { warnings: detail.warnings, evidence: detail.evidence })
  }

  const message = detail.missingReason ?? ''
  const options = { warnings: detail.warnings, evidence: detail.evidence }

  switch (detail.reasonCode) {
    case 'invalid-candidate':
      return invalidField(message, options)
    case 'ambiguous-result':
      return ambiguousField(message, options)
    case 'extractor-failure':
      return extractorFailureField(message, options)
    case 'upstream-stage-failure':
      return upstreamFailureField(message, { warnings: detail.warnings })
    default:
      return notFoundField(message, {
        ...options,
        reasonCode: notFoundReasonOf(detail.reasonCode),
      })
  }
}

/**
 * Build the structured outcome of the inpatient-days field from its detail.
 *
 * A recognized but rejected candidate is reported as `invalid`; a thrown
 * extractor is reported as `error`; every other miss is `not_found`.
 */
function toInpatientDaysFieldResult(detail: InpatientDaysExtractionDetail): FieldResult<number> {
  if (detail.value !== null) {
    return extractedField(detail.value, { warnings: detail.warnings, evidence: detail.evidence })
  }

  const message = detail.missingReason ?? ''
  const options = { warnings: detail.warnings, evidence: detail.evidence }

  if (detail.reasonCode === 'extractor-failure') {
    return extractorFailureField(message, options)
  }

  if (detail.reasonCode === 'upstream-stage-failure') {
    return upstreamFailureField(message, { warnings: detail.warnings })
  }

  if (detail.rejectedCandidate !== null) {
    return invalidField(message, options)
  }

  return notFoundField(message, { ...options, reasonCode: notFoundReasonOf(detail.reasonCode) })
}

/**
 * Build the structured outcome of the atrial-fibrillation field from its detail.
 *
 * The existing {@link AtrialFibrillationExtractionDetail.outcome} maps directly
 * onto the status: an accepted wording stays `extracted`, an ambiguous wording
 * becomes `ambiguous`, a technical failure becomes `error`, and every honest
 * miss (a missing section, no term or a negated mention) becomes `not_found`
 * with its own message. The typed warnings of the detail are carried over, so a
 * detected but unrestored ICD prefix is surfaced without downgrading the value.
 */
function toAtrialFibrillationFieldResult(
  detail: AtrialFibrillationExtractionDetail,
): FieldResult<string> {
  const options = { warnings: detail.warnings, evidence: detail.evidence }

  if (detail.value !== null) {
    return extractedField(detail.value, options)
  }

  switch (detail.outcome) {
    case 'ambiguous':
      return ambiguousField(
        'В разделе диагноза найдено несколько различных формулировок фибрилляции предсердий',
        options,
      )
    case 'error':
      return extractorFailureField(detail.missingReason ?? '', options)
    case 'missing-section':
      return notFoundField('Раздел «Заключительный клинический диагноз» не найден', {
        ...options,
        reasonCode: 'section-not-found',
      })
    case 'no-term':
      return notFoundField('В разделе диагноза не найдено упоминания фибрилляции предсердий', {
        ...options,
        reasonCode: 'diagnosis-term-not-found',
      })
    case 'negated':
      return notFoundField('Упоминание фибрилляции предсердий в разделе диагноза отрицается', {
        ...options,
        reasonCode: 'diagnosis-term-negated',
      })
    default:
      return notFoundField(detail.missingReason ?? '', options)
  }
}

/**
 * Narrow a detail reason code to a `not_found` reason code.
 *
 * A specific miss keeps its concrete code; every other value (including `null`)
 * falls back to the general `value-not-found`, so a detail that does not name a
 * more specific cause keeps the previous contract.
 */
function notFoundReasonOf(code: FieldReasonCode | null): NotFoundReasonCode {
  switch (code) {
    case 'section-not-found':
    case 'section-empty':
    case 'caption-not-found':
    case 'diagnosis-term-not-found':
    case 'diagnosis-term-negated':
      return code
    default:
      return 'value-not-found'
  }
}

/**
 * Build the per-field detail snapshot of one extraction run.
 *
 * The snapshot reuses the very details produced by the extractors, so it
 * reports the actual intermediate results of the same call and never re-runs
 * the extraction. The fields are kept in the report order.
 */
function buildSnapshot(
  fullName: FieldExtractionDetail,
  inpatientDays: InpatientDaysExtractionDetail,
  medicalHistory: FieldExtractionDetail,
  atrialFibrillationType: AtrialFibrillationExtractionDetail,
): ExtractionSnapshot {
  return {
    fields: [
      fullNameSnapshot(fullName),
      inpatientDaysSnapshot(inpatientDays),
      medicalHistorySnapshot(medicalHistory),
      atrialFibrillationSnapshot(atrialFibrillationType),
    ],
  }
}

/** Build the snapshot of the full-name field. */
function fullNameSnapshot(detail: FieldExtractionDetail): ExtractionFieldSnapshot {
  return {
    key: 'fullName',
    matchedCaption: detail.matchedCaption,
    recognizedCaption: detail.recognizedCaption,
    matchScore: detail.matchScore,
    sourceText: detail.sourceText,
    fullNameCleanup:
      detail.value === null
        ? null
        : {
            recognizedValue: detail.recognizedValue ?? detail.value,
            removedTokens: detail.removedTokens ?? [],
          },
    medicalHistoryCleanup: null,
    diagnosis: null,
  }
}

/** Build the snapshot of the inpatient-days field. */
function inpatientDaysSnapshot(detail: InpatientDaysExtractionDetail): ExtractionFieldSnapshot {
  return {
    key: 'inpatientDays',
    matchedCaption: detail.matchedCaption,
    recognizedCaption: detail.recognizedCaption,
    matchScore: detail.matchScore,
    sourceText: detail.sourceText,
    fullNameCleanup: null,
    medicalHistoryCleanup: null,
    diagnosis: null,
  }
}

/** Build the snapshot of the medical-history field. */
function medicalHistorySnapshot(detail: FieldExtractionDetail): ExtractionFieldSnapshot {
  return {
    key: 'medicalHistory',
    matchedCaption: detail.matchedCaption,
    recognizedCaption: detail.recognizedCaption,
    matchScore: detail.matchScore,
    sourceText: detail.sourceText,
    fullNameCleanup: null,
    medicalHistoryCleanup: {
      removedFragments: detail.removedFragments ?? [],
      rejectedFragments: detail.rejectedFragments ?? [],
    },
    diagnosis: null,
  }
}

/** Build the snapshot of the atrial-fibrillation field. */
function atrialFibrillationSnapshot(
  detail: AtrialFibrillationExtractionDetail,
): ExtractionFieldSnapshot {
  return {
    key: 'atrialFibrillationType',
    matchedCaption: null,
    recognizedCaption: null,
    matchScore: null,
    sourceText: detail.sourceText,
    fullNameCleanup: null,
    medicalHistoryCleanup: null,
    diagnosis: {
      outcome: detail.outcome,
      mergedText: detail.mergedText,
      candidates: detail.candidates,
      selectedCandidate: detail.selectedCandidate,
      codeRestoration: detail.codeRestoration,
    },
  }
}
