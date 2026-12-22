import { afterEach, describe, expect, it, vi } from 'vitest'
import { strFromU8, unzipSync } from 'fflate'
import * as XLSX from 'xlsx'

import {
  EXCEL_COLUMNS,
  EXCEL_MIME_TYPE,
  EXCEL_SHEET_NAME,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  SheetJSExporter,
  type ExcelRow,
} from '@/infrastructure/excel/index.ts'

const exporter = new SheetJSExporter()

/** Build a row with sensible defaults, overridable per field. */
function createRow(overrides: Partial<ExcelRow> = {}): ExcelRow {
  return {
    ФИО: 'Иванов Иван Иванович',
    'История болезни': 'Анамнез заболевания',
    'Количество дней в стационаре': 7,
    'Вид фибрилляции предсердий': 'Пароксизмальная',
    ...overrides,
  }
}

/** Parse a generated container back into a two-dimensional array of cells. */
function readRows(buffer: ArrayBuffer): unknown[][] {
  const workbook = XLSX.read(buffer, { type: 'array' })
  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  if (!sheet) {
    throw new Error(`The generated workbook is missing the "${EXCEL_SHEET_NAME}" sheet`)
  }
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true })
}

/** Alignment of a single cell style, as parsed by SheetJS. */
interface CellAlignment {
  wrapText?: boolean
}

/** A single cell format entry of the parsed workbook styles. */
interface CellXf {
  alignment?: CellAlignment
}

/** A parsed workbook that also exposes its style table. */
interface WorkbookWithStyles extends XLSX.WorkBook {
  Styles?: { CellXf?: CellXf[] }
}

/** Read a generated container together with its cell styles. */
function readStyledWorkbook(buffer: ArrayBuffer): WorkbookWithStyles {
  return XLSX.read(buffer, { type: 'array', cellStyles: true, cellNF: true })
}

/** Column widths, in characters, of a generated container. */
function readColumnWidths(buffer: ArrayBuffer): (number | undefined)[] {
  const sheet = readStyledWorkbook(buffer).Sheets[EXCEL_SHEET_NAME]
  if (!sheet?.['!cols']) {
    throw new Error('The generated workbook has no column widths')
  }
  return sheet['!cols'].map((column) => column.wch)
}

/** Whether any cell style of the workbook enables text wrapping. */
function hasWrapText(buffer: ArrayBuffer): boolean {
  return (readStyledWorkbook(buffer).Styles?.CellXf ?? []).some(
    (xf) => xf.alignment?.wrapText === true,
  )
}

/** A single cell of a worksheet, with a concrete type for its fields. */
function getCell(sheet: XLSX.WorkSheet | undefined, address: string): XLSX.CellObject | undefined {
  if (!sheet) {
    return undefined
  }
  return (sheet as unknown as Record<string, XLSX.CellObject | undefined>)[address]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SheetJSExporter', () => {
  it('returns a valid xlsx container', () => {
    const buffer = exporter.toArrayBuffer([createRow()])

    expect(buffer).toBeInstanceOf(ArrayBuffer)
    expect(buffer.byteLength).toBeGreaterThan(0)
    // Every `.xlsx` file is a ZIP archive, so it must start with the "PK\x03\x04" magic.
    expect(Array.from(new Uint8Array(buffer).slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
  })

  it('writes only the header, in the fixed column order, for an empty row set', () => {
    const rows = readRows(exporter.toArrayBuffer([]))

    expect(rows).toEqual([[...EXCEL_COLUMNS]])
  })

  it('writes one row per input row and preserves the order', () => {
    const rows = readRows(
      exporter.toArrayBuffer([
        createRow({ ФИО: 'Первый' }),
        createRow({ ФИО: 'Второй' }),
        createRow({ ФИО: 'Третий' }),
      ]),
    )

    expect(rows.slice(1).map((row) => row[0])).toEqual(['Первый', 'Второй', 'Третий'])
  })

  it('preserves Cyrillic text and line breaks inside cells', () => {
    const medicalHistory = 'Жалобы при поступлении.\nДиагноз при выписке:\nМерцательная аритмия'
    const rows = readRows(
      exporter.toArrayBuffer([
        createRow({ ФИО: 'Ёлкина Пётр', 'История болезни': medicalHistory }),
      ]),
    )

    expect(rows[1]?.[0]).toBe('Ёлкина Пётр')
    expect(rows[1]?.[1]).toBe(medicalHistory)
  })

  it('writes a numeric inpatient-days value as a number', () => {
    const rows = readRows(
      exporter.toArrayBuffer([createRow({ 'Количество дней в стационаре': 12 })]),
    )

    expect(rows[1]?.[2]).toBe(12)
  })

  it('writes an unknown inpatient-days value as an empty cell', () => {
    const rows = readRows(
      exporter.toArrayBuffer([createRow({ 'Количество дней в стационаре': null })]),
    )

    expect(rows[1]?.[2]).toBeUndefined()
  })

  it('handles cell values up to the Excel text limit', () => {
    // Excel caps the text of a single cell at 32767 characters.
    const largeValue = 'я'.repeat(32_767)
    const rows = readRows(exporter.toArrayBuffer([createRow({ 'История болезни': largeValue })]))

    expect(rows[1]?.[1]).toBe(largeValue)
  })

  it('sizes every column automatically within the configured bounds', () => {
    const widths = readColumnWidths(exporter.toArrayBuffer([createRow()]))

    expect(widths).toHaveLength(EXCEL_COLUMNS.length)
    for (const width of widths) {
      expect(width).toBeGreaterThanOrEqual(MIN_COLUMN_WIDTH)
      expect(width).toBeLessThanOrEqual(MAX_COLUMN_WIDTH)
    }
  })

  it('clamps a very long medical history to the maximum column width', () => {
    const widths = readColumnWidths(
      exporter.toArrayBuffer([createRow({ 'История болезни': 'я'.repeat(500) })]),
    )

    expect(widths[1]).toBe(MAX_COLUMN_WIDTH)
  })

  it('clamps a short column to the minimum column width', () => {
    // A header-only workbook leaves the "ФИО" column as short as possible.
    const widths = readColumnWidths(exporter.toArrayBuffer([]))

    expect(widths[0]).toBe(MIN_COLUMN_WIDTH)
  })

  it('measures a multi-line value by its longest line, not the total length', () => {
    const singleLine = readColumnWidths(
      exporter.toArrayBuffer([createRow({ 'История болезни': 'а' })]),
    )
    const multiLine = readColumnWidths(
      exporter.toArrayBuffer([createRow({ 'История болезни': 'а\nб\nв\nг\nд' })]),
    )

    expect(multiLine[1]).toBe(singleLine[1])
  })

  it('enables text wrapping on the cell styles of the container', () => {
    expect(hasWrapText(exporter.toArrayBuffer([createRow()]))).toBe(true)
  })

  it('serializes the wrapping alignment into the workbook styles part', () => {
    // The exporter relies on the writer to emit the per-cell alignment instead
    // of patching the styles XML by hand, so the produced container itself must
    // carry the wrapping flag. Inspecting the raw part guards against a writer
    // change silently dropping the style.
    const parts = unzipSync(new Uint8Array(exporter.toArrayBuffer([createRow()])))
    const styles = strFromU8(parts['xl/styles.xml'] ?? new Uint8Array())

    expect(styles).toMatch(/wrapText="(?:1|true)"/)
  })

  it('enables text wrapping even for a header-only workbook', () => {
    expect(hasWrapText(exporter.toArrayBuffer([]))).toBe(true)
  })

  it('applies a numeric format to the inpatient-days cell', () => {
    const sheet = readStyledWorkbook(
      exporter.toArrayBuffer([createRow({ 'Количество дней в стационаре': 12 })]),
    ).Sheets[EXCEL_SHEET_NAME]

    expect(getCell(sheet, 'C2')?.z).toBe('0')
    expect(getCell(sheet, 'C2')?.v).toBe(12)
  })

  it('keeps the numeric format for a zero inpatient-days value', () => {
    const sheet = readStyledWorkbook(
      exporter.toArrayBuffer([createRow({ 'Количество дней в стационаре': 0 })]),
    ).Sheets[EXCEL_SHEET_NAME]

    expect(getCell(sheet, 'C2')?.z).toBe('0')
    expect(getCell(sheet, 'C2')?.v).toBe(0)
  })

  it('leaves an unknown inpatient-days cell empty without a numeric format', () => {
    const sheet = readStyledWorkbook(
      exporter.toArrayBuffer([createRow({ 'Количество дней в стационаре': null })]),
    ).Sheets[EXCEL_SHEET_NAME]

    expect(getCell(sheet, 'C2')).toBeUndefined()
  })

  it('wraps the container in a Blob with the xlsx MIME type', async () => {
    const blob = exporter.toBlob([createRow()])

    expect(blob).toBeInstanceOf(Blob)
    expect(blob.type).toBe(EXCEL_MIME_TYPE)
    expect(blob.size).toBeGreaterThan(0)

    const buffer = await blob.arrayBuffer()
    expect(readRows(buffer)[1]?.[0]).toBe('Иванов Иван Иванович')
  })

  it('never performs a network request while generating the file', () => {
    const fetchSpy = vi.fn()
    const xhrSendSpy = vi.fn()
    const importScriptsSpy = vi.fn()
    const webSocketSpy = vi.fn()
    class FakeXMLHttpRequest {
      open = vi.fn()
      send = xhrSendSpy
    }
    class FakeWebSocket {
      constructor() {
        webSocketSpy()
      }
    }
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest)
    vi.stubGlobal('importScripts', importScriptsSpy)
    vi.stubGlobal('WebSocket', FakeWebSocket)

    exporter.toArrayBuffer([createRow()])
    exporter.toBlob([createRow()])

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSendSpy).not.toHaveBeenCalled()
    expect(importScriptsSpy).not.toHaveBeenCalled()
    expect(webSocketSpy).not.toHaveBeenCalled()
  })
})

describe('excel infrastructure barrel', () => {
  it('re-exports the exporter and its constants', () => {
    expect(typeof SheetJSExporter).toBe('function')
    expect(EXCEL_COLUMNS).toEqual([
      'ФИО',
      'История болезни',
      'Количество дней в стационаре',
      'Вид фибрилляции предсердий',
    ])
    expect(EXCEL_MIME_TYPE).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(MIN_COLUMN_WIDTH).toBeGreaterThan(0)
    expect(MAX_COLUMN_WIDTH).toBeGreaterThan(MIN_COLUMN_WIDTH)
  })
})
