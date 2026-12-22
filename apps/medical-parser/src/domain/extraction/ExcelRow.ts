/**
 * Model of a single row of the Excel export table.
 *
 * One row corresponds to one medical discharge document. The four columns and
 * their order are fixed by the export contract, so the header names double as
 * the keys of the row object. A missing value is represented by an empty
 * string for the text columns and by `null` for the numeric number-of-days
 * column, so that an unknown count is written as an empty cell rather than as
 * zero.
 */

/**
 * Column headers of the export table, in the order in which they appear in the
 * worksheet.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the fixed column order can be inspected at runtime.
 */
export const EXCEL_COLUMNS = [
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
] as const

/** Header of a single column of the export table. */
export type ExcelColumn = (typeof EXCEL_COLUMNS)[number]

/**
 * A single row of the export table.
 *
 * The row holds exactly the four columns of the export contract, in the fixed
 * order given by {@link EXCEL_COLUMNS}.
 */
export interface ExcelRow {
  /** Full name of the patient, or an empty string when unknown. */
  readonly ФИО: string

  /** Medical history description, or an empty string when unknown. */
  readonly 'История болезни': string

  /** Number of days spent in the inpatient department, or `null` when unknown. */
  readonly 'Количество дней в стационаре': number | null

  /** Type of atrial fibrillation, or an empty string when unknown. */
  readonly 'Вид фибрилляции предсердий': string
}
