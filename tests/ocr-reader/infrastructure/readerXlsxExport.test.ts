import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import type { ReaderAcceptedImage } from '../../../apps/ocr-reader/src/application/types/ReaderBatch.ts'
import type {
  ReaderFileResult,
  ReaderFileStatus,
  ReaderRunResult,
} from '../../../apps/ocr-reader/src/application/types/ReaderResult.ts'
import {
  buildReaderResultRows,
  createReaderResultExporter,
  EXCEL_MAX_CELL_LENGTH,
  EXCEL_MAX_LINE_BREAKS,
  READER_RESULT_COLUMNS,
  READER_RESULT_MIME_TYPE,
  READER_RESULT_SHEET_NAME,
} from '../../../apps/ocr-reader/src/infrastructure/excel/readerXlsxExport.ts'

/**
 * Coverage of the reader result XLSX formation.
 *
 * The generated container is read back with the same SheetJS library the
 * exporter uses, so the assertions inspect the real workbook (sheet name,
 * headers, cell values and cell types) instead of comparing source text or
 * snapshots. No browser download dialog is involved: the exporter only returns
 * a `Blob`.
 */

/** Build an accepted image whose identity is derived from its identifier. */
function accepted(id: string, name: string): ReaderAcceptedImage {
  const blob = new Blob(['pixels'], { type: 'image/png' })
  return {
    id,
    name,
    size: blob.size,
    lastModified: 0,
    mimeType: 'image/png',
    width: 10,
    height: 20,
    blob,
    task: {
      id,
      image: { id: `img-${id}`, name, blob, width: 10, height: 20, mimeType: 'image/png' },
    },
  }
}

/** Build a per-file result with the given status and text. */
function fileResult(taskId: string, status: ReaderFileStatus, text: string): ReaderFileResult {
  return {
    taskId,
    status,
    document:
      status === 'failed'
        ? null
        : { imageWidth: 10, imageHeight: 20, text, blocks: [{ id: 'block-0', text }] },
    error: status === 'failed' ? { code: 'recognition_failed', message: 'Ошибка' } : null,
  }
}

/** Build a run result from the given per-file results. */
function runResult(...files: readonly ReaderFileResult[]): ReaderRunResult {
  return { files }
}

/** Read a worksheet cell, with a concrete type for its fields. */
function getCell(sheet: XLSX.WorkSheet, address: string): XLSX.CellObject | undefined {
  return (sheet as unknown as Record<string, XLSX.CellObject | undefined>)[address]
}

/** Generate the workbook and read it back together with the raw blob. */
async function readWorkbook(
  result: ReaderRunResult,
  files: readonly ReaderAcceptedImage[],
): Promise<{ sheet: XLSX.WorkSheet; blob: Blob; rows: unknown[][] }> {
  const outcome = await createReaderResultExporter().toBlob(result, files)
  if (!outcome.ok) {
    throw new Error(`Expected a successful export, got ${outcome.code}`)
  }

  const workbook = XLSX.read(await outcome.blob.arrayBuffer(), { type: 'array' })
  const sheet = workbook.Sheets[READER_RESULT_SHEET_NAME]
  if (!sheet) {
    throw new Error(`The generated workbook is missing the "${READER_RESULT_SHEET_NAME}" sheet`)
  }

  return {
    sheet,
    blob: outcome.blob,
    rows: XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true }),
  }
}

describe('reader result XLSX export', () => {
  it('writes a single sheet with the exact headers and exactly two columns', async () => {
    const files = [accepted('a', 'document_01.png')]
    const { sheet, blob, rows } = await readWorkbook(
      runResult(fileResult('a', 'recognized', 'Текст первого документа')),
      files,
    )

    expect(blob.type).toBe(READER_RESULT_MIME_TYPE)
    expect(rows[0]).toEqual([...READER_RESULT_COLUMNS])
    expect(sheet['!ref']).toBe('A1:B2')
  })

  it('keeps one row per file in the original upload order', async () => {
    const files = [
      accepted('a', 'document_01.png'),
      accepted('b', 'document_02.jpg'),
      accepted('c', 'document_03.webp'),
    ]
    const { rows } = await readWorkbook(
      runResult(
        fileResult('c', 'recognized', 'третий'),
        fileResult('a', 'recognized', 'первый'),
        fileResult('b', 'recognized', 'второй'),
      ),
      files,
    )

    expect(rows.slice(1)).toEqual([
      ['document_03.webp', 'третий'],
      ['document_01.png', 'первый'],
      ['document_02.jpg', 'второй'],
    ])
  })

  it('keeps files with identical names as separate rows', async () => {
    const files = [accepted('a', 'scan.png'), accepted('b', 'scan.png')]
    const { rows } = await readWorkbook(
      runResult(
        fileResult('a', 'recognized', 'первый скан'),
        fileResult('b', 'recognized', 'второй скан'),
      ),
      files,
    )

    expect(rows.slice(1)).toEqual([
      ['scan.png', 'первый скан'],
      ['scan.png', 'второй скан'],
    ])
  })

  it('preserves the file name, Cyrillic text, line breaks and spaces verbatim', async () => {
    const text = '  Ёлкина Пётр  \nЖалобы при поступлении.\n\nДиагноз: мерцательная аритмия  '
    const files = [accepted('a', 'Выписка №1.PNG')]
    const { rows } = await readWorkbook(runResult(fileResult('a', 'recognized', text)), files)

    expect(rows[1]).toEqual(['Выписка №1.PNG', text])
  })

  it('writes both columns as string cells and never as formulas', async () => {
    const files = [accepted('a', '=file.png')]
    const { sheet } = await readWorkbook(runResult(fileResult('a', 'recognized', '=1+1')), files)

    const nameCell = getCell(sheet, 'A2')
    const textCell = getCell(sheet, 'B2')
    expect(nameCell?.t).toBe('s')
    expect(nameCell?.v).toBe('=file.png')
    expect(nameCell?.f).toBeUndefined()
    expect(textCell?.t).toBe('s')
    expect(textCell?.v).toBe('=1+1')
    expect(textCell?.f).toBeUndefined()
  })

  it('keeps values that start with a formula-like character as literal strings', async () => {
    const leading = ['=SUM(A1)', '+1', '-1', '@name']
    const files = leading.map((_value, index) => accepted(`id-${index}`, `f-${index}.png`))
    const { sheet } = await readWorkbook(
      runResult(...leading.map((value, index) => fileResult(`id-${index}`, 'recognized', value))),
      files,
    )

    leading.forEach((value, index) => {
      const cell = getCell(sheet, `B${index + 2}`)
      expect(cell?.t).toBe('s')
      expect(cell?.v).toBe(value)
      expect(cell?.f).toBeUndefined()
    })
  })

  it('includes an empty result and excludes files that failed recognition', async () => {
    const files = [accepted('a', 'empty.png'), accepted('b', 'failed.png'), accepted('c', 'ok.png')]
    const { rows } = await readWorkbook(
      runResult(
        fileResult('a', 'empty', ''),
        fileResult('b', 'failed', ''),
        fileResult('c', 'recognized', 'текст'),
      ),
      files,
    )

    expect(rows.slice(1)).toEqual([
      ['empty.png', ''],
      ['ok.png', 'текст'],
    ])
  })

  it('wraps the result column and keeps both columns at a readable width', async () => {
    const files = [accepted('a', 'a.png')]
    const outcome = await createReaderResultExporter().toBlob(
      runResult(fileResult('a', 'recognized', 'текст')),
      files,
    )
    if (!outcome.ok) {
      throw new Error('Expected a successful export')
    }

    const workbook = XLSX.read(await outcome.blob.arrayBuffer(), {
      type: 'array',
      cellStyles: true,
    })
    const sheet = workbook.Sheets[READER_RESULT_SHEET_NAME]
    if (!sheet) {
      throw new Error('The generated workbook is missing the result sheet')
    }
    const styles = (
      workbook as XLSX.WorkBook & {
        Styles?: { CellXf?: readonly { alignment?: { wrapText?: boolean } }[] }
      }
    ).Styles
    const wrapsText = (styles?.CellXf ?? []).some(
      (cellFormat) => cellFormat.alignment?.wrapText === true,
    )
    expect(wrapsText).toBe(true)
    expect(sheet['!cols']?.map((column) => column.wch)).toEqual([30, 80])
  })

  it('reports an unresolved file name instead of using the task identifier', async () => {
    const outcome = await createReaderResultExporter().toBlob(
      runResult(fileResult('missing', 'recognized', 'текст')),
      [accepted('a', 'a.png')],
    )

    expect(outcome).toEqual({ ok: false, code: 'unresolved_file_name', fileName: null })
  })

  it('refuses to truncate a value longer than an Excel cell', () => {
    const tooLong = 'я'.repeat(EXCEL_MAX_CELL_LENGTH + 1)
    const outcome = buildReaderResultRows(runResult(fileResult('a', 'recognized', tooLong)), [
      accepted('a', 'a.png'),
    ])

    expect(outcome).toEqual({ ok: false, code: 'cell_too_long', fileName: 'a.png' })
  })

  it('refuses a value with too many line breaks for an Excel cell', () => {
    const tooManyBreaks = `${'\n'.repeat(EXCEL_MAX_LINE_BREAKS + 1)}x`
    const outcome = buildReaderResultRows(runResult(fileResult('a', 'recognized', tooManyBreaks)), [
      accepted('a', 'a.png'),
    ])

    expect(outcome).toEqual({ ok: false, code: 'too_many_line_breaks', fileName: 'a.png' })
  })

  it('does not produce a partial file when a value exceeds an Excel limit', async () => {
    const tooLong = 'я'.repeat(EXCEL_MAX_CELL_LENGTH + 1)
    const outcome = await createReaderResultExporter().toBlob(
      runResult(fileResult('a', 'recognized', 'ок'), fileResult('b', 'recognized', tooLong)),
      [accepted('a', 'a.png'), accepted('b', 'b.png')],
    )

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.code).toBe('cell_too_long')
      expect(outcome.fileName).toBe('b.png')
    }
  })
})
