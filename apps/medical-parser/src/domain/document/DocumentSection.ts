import { isTextBounds, type TextBounds } from '@/domain/document/TextBounds.ts'

/**
 * Kinds of sections recognized in a medical discharge document.
 *
 * Declared as a constant tuple so that the matching union type can be derived
 * from it and the available section kinds can also be inspected at runtime.
 *
 * Only structural regions introduced by a section heading are listed here. The
 * number of inpatient days is a field signature inside the patient-information
 * region rather than a section of its own, so it is deliberately absent: the
 * signature «Количество дней нахождения в медицинской организации» is matched
 * by the field extraction (see `FIELD_CAPTIONS.inpatientDays`) and must never
 * open a section.
 */
export const DOCUMENT_SECTION_TYPES = ['patientInfo', 'diagnosis', 'medicalHistory'] as const

/** Kind of a {@link DocumentSection}. */
export type DocumentSectionType = (typeof DOCUMENT_SECTION_TYPES)[number]

/** Source membership captured when the actual section is constructed. */
export interface SectionProvenance {
  readonly headingBlockIds: readonly string[]
  readonly bodyBlockIds: readonly string[]
}

/**
 * A logical section of a medical discharge document.
 *
 * A section bundles the heading that was recognized for it with the text of
 * its body and the rectangle it occupies in the source image. Sections are the
 * bridge between the layout analysis (`TextLine`/`TextParagraph`) and field
 * extraction: extraction reads the `text` of the section that matches the
 * requested {@link DocumentSectionType}.
 *
 * A section may have no heading (`title` is `null`) and may have empty `text`
 * when the heading was found but no body was recognized.
 */
export interface DocumentSection {
  /** Absent for legacy or manually supplied sections. */
  readonly provenance?: SectionProvenance

  /** Kind of the section. */
  readonly type: DocumentSectionType

  /** Recognized heading of the section, or `null` when it has no heading. */
  readonly title: string | null

  /** Text of the section body, excluding the heading. */
  readonly text: string

  /** Bounding box of the section in the source image. */
  readonly bounds: TextBounds
}

/**
 * Check whether a value is a known document section type.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link DOCUMENT_SECTION_TYPES}.
 */
export function isDocumentSectionType(value: unknown): value is DocumentSectionType {
  return typeof value === 'string' && (DOCUMENT_SECTION_TYPES as readonly string[]).includes(value)
}

/**
 * Check whether a value is a well-formed {@link DocumentSection}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries a known type, a string or `null` title, a text
 *   and valid bounds.
 */
export function isDocumentSection(value: unknown): value is DocumentSection {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly type?: unknown
    readonly title?: unknown
    readonly text?: unknown
    readonly bounds?: unknown
  }

  return (
    isDocumentSectionType(candidate.type) &&
    (candidate.title === null || typeof candidate.title === 'string') &&
    typeof candidate.text === 'string' &&
    isTextBounds(candidate.bounds)
  )
}
