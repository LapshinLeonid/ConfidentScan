/**
 * Flat scalar/null representation of the four target fields.
 *
 * This is the shape the export stage and the compatible machine reports expect:
 * one value per field, with `null` standing for "not extracted". It is the
 * projection target of {@link ExtractionResult} and keeps the historical flat
 * contract, so consumers of the flat representation only ever read this shape.
 */
export interface ExtractionValues {
  /** Full name of the patient, or `null` when it was not extracted. */
  readonly fullName: string | null

  /** Medical history description, or `null` when it was not extracted. */
  readonly medicalHistory: string | null

  /** Number of days spent in the inpatient department, or `null` when unknown. */
  readonly inpatientDays: number | null

  /** Type of atrial fibrillation, or `null` when it was not extracted. */
  readonly atrialFibrillationType: string | null
}
