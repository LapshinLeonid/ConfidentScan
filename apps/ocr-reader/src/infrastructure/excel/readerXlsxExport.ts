import type {
  ReaderResultExportErrorCode,
  ReaderResultExporter,
  ReaderResultExportOutcome,
} from '../../application/ports/ReaderResultExporter.ts'
import type { ReaderAcceptedImage } from '../../application/types/ReaderBatch.ts'
import type { ReaderRunResult } from '../../application/types/ReaderResult.ts'

/** MIME type of an `.xlsx` file, used for the generated `Blob`. */
export const READER_RESULT_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Name of the single worksheet that holds the export rows. */
export const READER_RESULT_SHEET_NAME = 'Результаты'

/** Exact header row of the export table, in column order. */
export const READER_RESULT_COLUMNS = ['Имя файла', 'Результат распознавания'] as const

/** Character width of the «Имя файла» column. */
export const READER_RESULT_NAME_COLUMN_WIDTH = 30

/** Character width of the «Результат распознавания» column. */
export const READER_RESULT_TEXT_COLUMN_WIDTH = 80

/** Maximum number of characters Excel allows in a single cell. */
export const EXCEL_MAX_CELL_LENGTH = 32767

/** Maximum number of line breaks Excel allows in a single cell. */
export const EXCEL_MAX_LINE_BREAKS = 253

/** One row of the export table: an original file name and its recognized text. */
export interface ReaderResultRow {
  /** Original name of the source file, preserved verbatim. */
  readonly name: string

  /** Recognized text of the file, preserved verbatim; may be empty. */
  readonly text: string
}

/**
 * Outcome of mapping a run result onto export rows.
 *
 * A `false` discriminant carries the same failure codes the port exposes,
 * except for the workbook-wide `generation_failed`, which can only occur once
 * the workbook is actually serialized.
 */
export type ReaderResultRowsOutcome =
  | { readonly ok: true; readonly rows: readonly ReaderResultRow[] }
  | {
      readonly ok: false
      readonly code: Exclude<ReaderResultExportErrorCode, 'generation_failed'>
      readonly fileName: string | null
    }

/**
 * Check whether a value exceeds an Excel cell limit.
 *
 * Args:
 *   value: Cell value to check.
 *
 * Returns:
 *   The failure code when the value is too long or carries too many line
 *   breaks, or `null` when it fits a single cell.
 */
function checkCellLimits(
  value: string,
): Extract<ReaderResultExportErrorCode, 'cell_too_long' | 'too_many_line_breaks'> | null {
  if (value.length > EXCEL_MAX_CELL_LENGTH) {
    return 'cell_too_long'
  }

  let lineBreaks = 0
  for (const character of value) {
    if (character === '\n') {
      lineBreaks += 1
      if (lineBreaks > EXCEL_MAX_LINE_BREAKS) {
        return 'too_many_line_breaks'
      }
    }
  }

  return null
}

/**
 * Map a run result onto the export rows of the workbook.
 *
 * The result files are visited in their original order and every received
 * document keeps its own row: `recognized` and `empty` files are both exported
 * (an empty text stays an empty string), while `failed` files produce no row
 * because they carry no recognized text. Two files that share a name stay
 * separate rows because the mapping is addressed by the unique task identifier.
 * A result whose task cannot be resolved to an accepted image, or a value that
 * does not fit an Excel cell, aborts the export instead of producing a partial
 * or truncated file.
 *
 * Args:
 *   result: Result of the last run.
 *   files: Accepted images of the batch, in selection order.
 *
 * Returns:
 *   The ordered export rows, or the reason the export must not proceed.
 */
export function buildReaderResultRows(
  result: ReaderRunResult,
  files: readonly ReaderAcceptedImage[],
): ReaderResultRowsOutcome {
  const rows: ReaderResultRow[] = []

  for (const file of result.files) {
    if (file.status === 'failed') {
      continue
    }

    const name = files.find((accepted) => accepted.id === file.taskId)?.name
    if (name === undefined) {
      return { ok: false, code: 'unresolved_file_name', fileName: null }
    }

    const nameIssue = checkCellLimits(name)
    if (nameIssue !== null) {
      return { ok: false, code: nameIssue, fileName: name }
    }

    const text = file.document?.text ?? ''
    const textIssue = checkCellLimits(text)
    if (textIssue !== null) {
      return { ok: false, code: textIssue, fileName: name }
    }

    rows.push({ name, text })
  }

  return { ok: true, rows }
}

/** The SheetJS namespace type, so the lazy loader stays fully typed. */
type XlsxModule = typeof import('xlsx')

/**
 * Load the XLSX library on demand.
 *
 * The library is imported lazily so it never inflates the initial reader
 * bundle: it is fetched only when the user actually asks for an export. The
 * CommonJS build may surface its API either directly on the namespace or under
 * `default`, depending on the module interop, so both shapes are supported.
 *
 * Returns:
 *   The resolved SheetJS namespace.
 */
async function loadXlsx(): Promise<XlsxModule> {
  const imported = (await import('xlsx')) as XlsxModule & { readonly default?: XlsxModule }
  return imported.default ?? imported
}

/**
 * Build the single worksheet of the export.
 *
 * Both columns are written as string cells, so a value that merely starts with
 * `=`, `+`, `-` or `@` stays a literal string and is never interpreted as a
 * formula, number or date. The second column wraps its text, and both columns
 * get a fixed, readable width.
 *
 * Args:
 *   XLSX: Loaded SheetJS namespace.
 *   rows: Export rows, in worksheet order.
 *
 * Returns:
 *   A worksheet whose first row is the header and whose remaining rows follow
 *   the input order.
 */
function buildWorksheet(
  XLSX: XlsxModule,
  rows: readonly ReaderResultRow[],
): import('xlsx').WorkSheet {
  const data: string[][] = [[...READER_RESULT_COLUMNS], ...rows.map((row) => [row.name, row.text])]
  const worksheet = XLSX.utils.aoa_to_sheet(data)
  worksheet['!cols'] = [
    { wch: READER_RESULT_NAME_COLUMN_WIDTH },
    { wch: READER_RESULT_TEXT_COLUMN_WIDTH },
  ]

  const cells = worksheet as unknown as Record<string, import('xlsx').CellObject | undefined>
  for (let row = 1; row <= rows.length; row += 1) {
    const address = XLSX.utils.encode_cell({ r: row, c: 1 })
    const cell = cells[address]
    if (cell !== undefined) {
      cell.s = { alignment: { wrapText: true, vertical: 'top' } }
    }
  }

  return worksheet
}

/**
 * Build the reader result exporter.
 *
 * The returned exporter turns a run result into a single-sheet workbook and
 * serializes it in memory; it performs no network request and never touches the
 * file system, so the file stays on the user's device. Validation failures and
 * serialization failures are reported through the outcome instead of a
 * truncated file.
 *
 * Returns:
 *   A stateless {@link ReaderResultExporter}.
 */
export function createReaderResultExporter(): ReaderResultExporter {
  return {
    async toBlob(
      result: ReaderRunResult,
      files: readonly ReaderAcceptedImage[],
    ): Promise<ReaderResultExportOutcome> {
      const outcome = buildReaderResultRows(result, files)
      if (!outcome.ok) {
        return { ok: false, code: outcome.code, fileName: outcome.fileName }
      }

      try {
        const XLSX = await loadXlsx()
        const workbook = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(
          workbook,
          buildWorksheet(XLSX, outcome.rows),
          READER_RESULT_SHEET_NAME,
        )
        const arrayBuffer = XLSX.write(workbook, {
          bookType: 'xlsx',
          type: 'array',
        }) as ArrayBuffer

        return { ok: true, blob: new Blob([arrayBuffer], { type: READER_RESULT_MIME_TYPE }) }
      } catch {
        return { ok: false, code: 'generation_failed', fileName: null }
      }
    },
  }
}
