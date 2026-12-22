/**
 * Infrastructure wrapper around `xlsx-js-style` (imported as `xlsx`) that
 * turns a set of export rows into the binary content of a formatted `.xlsx`
 * file.
 *
 * The wrapper is the only place in the application that touches the SheetJS
 * API. It converts rows to a worksheet in memory and serializes the workbook
 * with `XLSX.write`, which is a pure, synchronous operation: no backend, no
 * network request and no access to the file system are involved, so the file is
 * produced entirely on the client. The binary result is returned as an
 * `ArrayBuffer` (the raw `.xlsx` container) or wrapped in a `Blob` ready to be
 * handed to the browser download API.
 *
 * Beyond writing the values verbatim, the wrapper applies the cell formatting
 * required by the export contract: bounded automatic column widths, text
 * wrapping for long values, and a numeric format for the inpatient-days
 * column. Cyrillic text and embedded line breaks are preserved as-is.
 *
 * Unlike the community edition of SheetJS, `xlsx-js-style` serializes the
 * per-cell style table, so the wrapping alignment written through `cell.s` is
 * emitted into the workbook styles directly. The exporter therefore relies on
 * the writer instead of patching the generated `xl/styles.xml` part by hand,
 * which keeps the formatting independent of the exact XML markup the writer
 * produces.
 */

import * as XLSX from 'xlsx'

import type { ExcelExporter } from '@/application/ports/ExcelExporter.ts'
import { EXCEL_COLUMNS, type ExcelColumn, type ExcelRow } from '@/domain/extraction/ExcelRow.ts'

/** MIME type of an `.xlsx` file, used for the generated {@link Blob}. */
export const EXCEL_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Name of the single worksheet that holds the export rows. */
export const EXCEL_SHEET_NAME = 'Результаты'

/** Lower bound, in characters, applied to every automatically sized column. */
export const MIN_COLUMN_WIDTH = 10

/** Upper bound, in characters, applied to every automatically sized column. */
export const MAX_COLUMN_WIDTH = 60

/** Extra characters added to the longest value so text is not cramped. */
const COLUMN_WIDTH_PADDING = 2

/** Raw value of a single cell of the export grid. */
type CellValue = string | number | null

/** Column whose cells carry a numeric format. */
const DAYS_COLUMN: ExcelColumn = 'Количество дней в стационаре'

/** Index of the numeric inpatient-days column within {@link EXCEL_COLUMNS}. */
const DAYS_COLUMN_INDEX = EXCEL_COLUMNS.indexOf(DAYS_COLUMN)

/** Number format applied to the inpatient-days column. */
const DAYS_NUMBER_FORMAT = '0'

/**
 * Length, in characters, of the longest line of a cell value.
 *
 * A value that contains line breaks is measured line by line, so the width of a
 * multi-line cell reflects its widest line rather than the total text length.
 *
 * Args:
 *   value: Raw cell value; `null` and `undefined` measure as zero.
 *
 * Returns:
 *   The length of the longest line of the string representation of the value.
 */
function longestLineLength(value: CellValue | undefined): number {
  if (value === null || value === undefined) {
    return 0
  }
  return String(value)
    .split('\n')
    .reduce((longest, line) => Math.max(longest, line.length), 0)
}

/**
 * Compute bounded automatic widths for every column of the export table.
 *
 * Each column is sized to its longest line (header included) plus a small
 * padding and then clamped to the [{@link MIN_COLUMN_WIDTH},
 * {@link MAX_COLUMN_WIDTH}] range, so very long medical histories do not blow
 * the column up to an unusable width.
 *
 * Args:
 *   data: Two-dimensional grid of raw cell values, header row first.
 *
 * Returns:
 *   One {@link XLSX.ColInfo} per column, in column order.
 */
function computeColumnWidths(data: readonly (readonly CellValue[])[]): XLSX.ColInfo[] {
  const columnCount = data[0]?.length ?? EXCEL_COLUMNS.length
  const widths: XLSX.ColInfo[] = []
  for (let column = 0; column < columnCount; column += 1) {
    let longest = 0
    for (const row of data) {
      longest = Math.max(longest, longestLineLength(row[column]))
    }
    const width = Math.max(
      MIN_COLUMN_WIDTH,
      Math.min(MAX_COLUMN_WIDTH, longest + COLUMN_WIDTH_PADDING),
    )
    widths.push({ wch: width })
  }
  return widths
}

/**
 * Apply the per-cell formatting to a worksheet.
 *
 * Every non-empty cell gets a wrapping alignment so long values (most notably
 * the medical history) are shown on several lines. The inpatient-days column
 * additionally receives a numeric format, including a genuine `0` value, while
 * a missing value keeps the cell empty.
 *
 * Args:
 *   worksheet: Worksheet whose cells are formatted in place.
 *   data: Two-dimensional grid of raw cell values, header row first.
 */
function applyCellFormats(
  worksheet: XLSX.WorkSheet,
  data: readonly (readonly CellValue[])[],
): void {
  const cells = worksheet as unknown as Record<string, XLSX.CellObject | undefined>
  data.forEach((row, rowIndex) => {
    row.forEach((_value, columnIndex) => {
      const address = XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex })
      const cell = cells[address]
      if (cell === undefined) {
        return
      }
      cell.s = { alignment: { wrapText: true, vertical: 'top' } }
      if (columnIndex === DAYS_COLUMN_INDEX && typeof cell.v === 'number') {
        cell.z = DAYS_NUMBER_FORMAT
      }
    })
  })
}

/**
 * Build a worksheet from the given rows.
 *
 * Args:
 *   rows: Export rows to write, in the order in which they should appear.
 *
 * Returns:
 *   A SheetJS worksheet whose first row is the header and whose remaining rows
 *   follow the input order, with bounded column widths and cell formatting.
 */
function buildWorksheet(rows: readonly ExcelRow[]): XLSX.WorkSheet {
  const data: CellValue[][] = [
    [...EXCEL_COLUMNS],
    ...rows.map((row) => EXCEL_COLUMNS.map((column) => row[column])),
  ]
  const worksheet = XLSX.utils.aoa_to_sheet(data)
  worksheet['!cols'] = computeColumnWidths(data)
  applyCellFormats(worksheet, data)
  return worksheet
}

/**
 * Build a single-sheet workbook from the given rows.
 *
 * Args:
 *   rows: Export rows to write.
 *
 * Returns:
 *   A SheetJS workbook with one worksheet named {@link EXCEL_SHEET_NAME}.
 */
function buildWorkbook(rows: readonly ExcelRow[]): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, buildWorksheet(rows), EXCEL_SHEET_NAME)
  return workbook
}

/**
 * Infrastructure wrapper that serializes export rows into an `.xlsx` file.
 *
 * The class holds no state: every call is a pure transformation of the given
 * rows into a fresh binary container. It never performs a network request and
 * works both in the browser and in a DOM-less environment such as Node.js.
 */
export class SheetJSExporter implements ExcelExporter {
  /**
   * Serialize the given rows into the raw `.xlsx` container.
   *
   * Args:
   *   rows: Export rows to write. An empty list produces a workbook with the
   *     header row only.
   *
   * Returns:
   *   The binary content of the `.xlsx` file as an `ArrayBuffer`.
   */
  toArrayBuffer(rows: readonly ExcelRow[]): ArrayBuffer {
    return XLSX.write(buildWorkbook(rows), {
      bookType: 'xlsx',
      type: 'array',
    }) as ArrayBuffer
  }

  /**
   * Serialize the given rows into an `.xlsx` `Blob`.
   *
   * Args:
   *   rows: Export rows to write.
   *
   * Returns:
   *   A `Blob` of MIME type {@link EXCEL_MIME_TYPE} carrying the `.xlsx`
   *   container, ready to be downloaded by the browser.
   */
  toBlob(rows: readonly ExcelRow[]): Blob {
    return new Blob([this.toArrayBuffer(rows)], { type: EXCEL_MIME_TYPE })
  }
}
