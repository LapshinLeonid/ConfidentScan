import { afterEach, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'

import { ExcelExportService, toExcelRow, toExcelRows } from '@/application/services/index.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob, ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'
import { createUpstreamFailureResult } from '@/domain/extraction/index.ts'
import type { ExtractionValues } from '@/domain/extraction/index.ts'
import {
  EXCEL_COLUMNS,
  EXCEL_MIME_TYPE,
  EXCEL_SHEET_NAME,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  SheetJSExporter,
} from '@/infrastructure/excel/index.ts'
import {
  makeExtractionResult,
  makeExtractionValues,
} from '../../helpers/extractionResultFixtures.ts'

/** Build a flat extraction projection with defaults, overridable per field. */
function createResult(overrides: Partial<ExtractionValues> = {}): ExtractionValues {
  return {
    fullName: 'Иванов Иван Иванович',
    medicalHistory: 'Анамнез заболевания',
    inpatientDays: 7,
    atrialFibrillationType: 'Пароксизмальная',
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

/** Number of columns of a generated container, taken from the worksheet range. */
function readColumnCount(buffer: ArrayBuffer): number {
  const workbook = XLSX.read(buffer, { type: 'array' })
  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  if (!sheet?.['!ref']) {
    throw new Error(`The generated workbook is missing the "${EXCEL_SHEET_NAME}" sheet range`)
  }
  return XLSX.utils.decode_range(sheet['!ref']).e.c + 1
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('toExcelRow', () => {
  it('maps every field of a fully filled extraction result', () => {
    expect(toExcelRow(createResult())).toEqual({
      ФИО: 'Иванов Иван Иванович',
      'История болезни': 'Анамнез заболевания',
      'Количество дней в стационаре': 7,
      'Вид фибрилляции предсердий': 'Пароксизмальная',
    })
  })

  it('does not mutate the extraction result', () => {
    const result = createResult()
    const snapshot = { ...result }

    toExcelRow(result)

    expect(result).toEqual(snapshot)
  })

  it('returns a fresh row on each call', () => {
    const result = createResult()

    expect(toExcelRow(result)).not.toBe(toExcelRow(result))
  })

  it('maps every null text field to an empty string and null days to null', () => {
    expect(toExcelRow(makeExtractionValues())).toEqual({
      ФИО: '',
      'История болезни': '',
      'Количество дней в стационаре': null,
      'Вид фибрилляции предсердий': '',
    })
  })

  it('keeps a zero inpatient-days value instead of emptying the cell', () => {
    expect(toExcelRow(createResult({ inpatientDays: 0 }))['Количество дней в стационаре']).toBe(0)
  })

  it('preserves line breaks in the medical history', () => {
    const medicalHistory = 'Жалобы при поступлении.\nДиагноз при выписке:\nМерцательная аритмия'

    expect(toExcelRow(createResult({ medicalHistory }))['История болезни']).toBe(medicalHistory)
  })

  it('preserves Cyrillic and special characters verbatim', () => {
    const fullName = 'Ёлкина Пётр О’Брайен'
    const fibrillation = 'Пароксизмальная (персистирующая) — 2 тип; №5'

    const row = toExcelRow(createResult({ fullName, atrialFibrillationType: fibrillation }))

    expect(row['ФИО']).toBe(fullName)
    expect(row['Вид фибрилляции предсердий']).toBe(fibrillation)
  })

  it('produces an empty row when the extraction result is null', () => {
    expect(toExcelRow(null)).toEqual({
      ФИО: '',
      'История болезни': '',
      'Количество дней в стационаре': null,
      'Вид фибрилляции предсердий': '',
    })
  })

  it('produces an empty row when the extraction result is undefined', () => {
    expect(toExcelRow(undefined)).toEqual({
      ФИО: '',
      'История болезни': '',
      'Количество дней в стационаре': null,
      'Вид фибрилляции предсердий': '',
    })
  })
})

describe('ExcelExportService', () => {
  const service = new ExcelExportService(new SheetJSExporter())

  it('produces a valid xlsx container', () => {
    const buffer = service.toArrayBuffer([createResult()])

    expect(buffer).toBeInstanceOf(ArrayBuffer)
    expect(buffer.byteLength).toBeGreaterThan(0)
    // Every `.xlsx` file is a ZIP archive, so it must start with the "PK\x03\x04" magic.
    expect(Array.from(new Uint8Array(buffer).slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
  })

  it('writes exactly four columns with the fixed headers in order', () => {
    const buffer = service.toArrayBuffer([createResult()])
    const rows = readRows(buffer)

    expect(rows[0]).toEqual([...EXCEL_COLUMNS])
    expect(readColumnCount(buffer)).toBe(4)
  })

  it('writes only the header for an empty batch', () => {
    const buffer = service.toArrayBuffer([])
    const rows = readRows(buffer)

    expect(rows).toEqual([[...EXCEL_COLUMNS]])
    expect(readColumnCount(buffer)).toBe(4)
  })

  it('writes one row per input entry and preserves the order', () => {
    const rows = readRows(
      service.toArrayBuffer([
        createResult({ fullName: 'Первый' }),
        createResult({ fullName: 'Второй' }),
        createResult({ fullName: 'Третий' }),
      ]),
    )

    expect(rows).toHaveLength(4)
    expect(rows.slice(1).map((row) => row[0])).toEqual(['Первый', 'Второй', 'Третий'])
  })

  it('maps a single extraction result to a single data row', () => {
    const rows = readRows(service.toArrayBuffer([createResult()]))

    expect(rows).toHaveLength(2)
    expect(rows[1]).toEqual(['Иванов Иван Иванович', 'Анамнез заболевания', 7, 'Пароксизмальная'])
  })

  it('maps a missing result to a row with empty cells', () => {
    const rows = readRows(service.toArrayBuffer([makeExtractionValues()]))

    expect(rows).toHaveLength(2)
    expect(rows[1]).toEqual(['', '', undefined, ''])
  })

  it('preserves Cyrillic, line breaks and the numeric days value', () => {
    const medicalHistory = 'Жалобы при поступлении.\nДиагноз при выписке:\nМерцательная аритмия'
    const rows = readRows(
      service.toArrayBuffer([
        createResult({
          fullName: 'Ёлкина Пётр О’Брайен',
          medicalHistory,
          inpatientDays: 0,
        }),
      ]),
    )

    expect(rows[1]?.[0]).toBe('Ёлкина Пётр О’Брайен')
    expect(rows[1]?.[1]).toBe(medicalHistory)
    expect(rows[1]?.[2]).toBe(0)
  })

  it('applies bounded automatic column widths to the exported workbook', () => {
    const widths = readColumnWidths(service.toArrayBuffer([createResult()]))

    expect(widths).toHaveLength(EXCEL_COLUMNS.length)
    for (const width of widths) {
      expect(width).toBeGreaterThanOrEqual(MIN_COLUMN_WIDTH)
      expect(width).toBeLessThanOrEqual(MAX_COLUMN_WIDTH)
    }
  })

  it('enables text wrapping and the numeric days format in the exported workbook', () => {
    const buffer = service.toArrayBuffer([createResult()])
    const sheet = readStyledWorkbook(buffer).Sheets[EXCEL_SHEET_NAME]

    expect(hasWrapText(buffer)).toBe(true)
    expect(getCell(sheet, 'C2')?.z).toBe('0')
  })

  it('preserves Cyrillic and line breaks while formatting is enabled', () => {
    const medicalHistory = 'Жалобы при поступлении.\nДиагноз при выписке:\nМерцательная аритмия'
    const buffer = service.toArrayBuffer([
      createResult({ fullName: 'Ёлкина Пётр О’Брайен', medicalHistory, inpatientDays: 0 }),
    ])
    const sheet = readStyledWorkbook(buffer).Sheets[EXCEL_SHEET_NAME]

    expect(getCell(sheet, 'A2')?.v).toBe('Ёлкина Пётр О’Брайен')
    expect(getCell(sheet, 'B2')?.v).toBe(medicalHistory)
    expect(getCell(sheet, 'C2')?.v).toBe(0)
    expect(getCell(sheet, 'C2')?.z).toBe('0')
  })

  it('clamps a very long medical history to the maximum column width', () => {
    const buffer = service.toArrayBuffer([createResult({ medicalHistory: 'я'.repeat(500) })])

    expect(readColumnWidths(buffer)[1]).toBe(MAX_COLUMN_WIDTH)
  })

  it('returns a Blob with the xlsx MIME type', async () => {
    const blob = service.toBlob([createResult()])

    expect(blob).toBeInstanceOf(Blob)
    expect(blob.type).toBe(EXCEL_MIME_TYPE)
    expect(blob.size).toBeGreaterThan(0)

    const buffer = await blob.arrayBuffer()
    expect(readRows(buffer)[1]?.[0]).toBe('Иванов Иван Иванович')
  })

  it('maps every extraction result exactly once', () => {
    const results = [createResult({ fullName: 'A' }), createResult({ fullName: 'B' })]

    expect(service.toRows(results)).toEqual(results.map((result) => toExcelRow(result)))
  })

  it('delegates serialization to the injected exporter', () => {
    const exporter = new SheetJSExporter()
    const toBlobSpy = vi.spyOn(exporter, 'toBlob')
    const toArrayBufferSpy = vi.spyOn(exporter, 'toArrayBuffer')
    const injected = new ExcelExportService(exporter)

    injected.toBlob([createResult()])
    injected.toArrayBuffer([createResult()])

    expect(toBlobSpy).toHaveBeenCalledTimes(1)
    // `toBlob` delegates to `toArrayBuffer` internally, so the spy sees two calls.
    expect(toArrayBufferSpy).toHaveBeenCalledTimes(2)
    expect(toBlobSpy.mock.calls[0]?.[0]).toEqual([toExcelRow(createResult())])
  })

  it('never performs a network request while generating the file', () => {
    const fetchSpy = vi.fn()
    const xhrSendSpy = vi.fn()
    class FakeXMLHttpRequest {
      open = vi.fn()
      send = xhrSendSpy
    }
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest)

    service.toArrayBuffer([createResult()])
    service.toBlob([createResult()])

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSendSpy).not.toHaveBeenCalled()
  })
})

describe('toExcelRows / batch job aggregation', () => {
  /** Build a document with the given identifier. */
  function createDocument(id: string): Document {
    return {
      id,
      image: {
        id: `img-${id}`,
        name: `${id}.png`,
        blob: new Blob(['pixels'], { type: 'image/png' }),
        width: 100,
        height: 100,
        mimeType: 'image/png',
      },
      status: 'uploaded',
    }
  }

  /** Build a completed job result for the given document. */
  function completedResult(
    documentId: string,
    overrides: Partial<ExtractionValues> = {},
  ): ProcessingJobResult {
    return { documentId, status: 'completed', extractionResult: makeExtractionResult(overrides) }
  }

  /** Build a failed job result for the given document. */
  function failedResult(documentId: string): ProcessingJobResult {
    return {
      documentId,
      status: 'failed',
      extractionResult: createUpstreamFailureResult('Не удалось распознать текст'),
      errorMessage: 'Не удалось распознать текст',
    }
  }

  /** Build a job from the given documents and results. */
  function createJob(
    documents: readonly Document[],
    results: readonly ProcessingJobResult[],
  ): ProcessingJob {
    return { id: 'job-1', documents, status: 'completed', results }
  }

  it('produces exactly one row per document, in upload order', () => {
    const documents = [createDocument('a'), createDocument('b'), createDocument('c')]
    const job = createJob(documents, [
      completedResult('a', createResult({ fullName: 'Первый' })),
      completedResult('b', createResult({ fullName: 'Второй' })),
      completedResult('c', createResult({ fullName: 'Третий' })),
    ])

    expect(toExcelRows(job).map((row) => row['ФИО'])).toEqual(['Первый', 'Второй', 'Третий'])
  })

  it('keeps the upload order even when the results arrive shuffled', () => {
    const documents = [createDocument('a'), createDocument('b'), createDocument('c')]
    const job = createJob(documents, [
      completedResult('c', createResult({ fullName: 'Третий' })),
      completedResult('a', createResult({ fullName: 'Первый' })),
      completedResult('b', createResult({ fullName: 'Второй' })),
    ])

    expect(toExcelRows(job).map((row) => row['ФИО'])).toEqual(['Первый', 'Второй', 'Третий'])
  })

  it('keeps the correspondence between a document and its row', () => {
    const documents = [createDocument('a'), createDocument('b')]
    const job = createJob(documents, [
      completedResult('b', createResult({ fullName: 'Второй' })),
      completedResult('a', createResult({ fullName: 'Первый' })),
    ])

    const rows = toExcelRows(job)

    expect(rows[0]?.['ФИО']).toBe('Первый')
    expect(rows[1]?.['ФИО']).toBe('Второй')
  })

  it('emits an empty row for a failed document without interrupting the batch', () => {
    const documents = [createDocument('a'), createDocument('b'), createDocument('c')]
    const job = createJob(documents, [
      completedResult('a', createResult({ fullName: 'Первый' })),
      failedResult('b'),
      completedResult('c', createResult({ fullName: 'Третий' })),
    ])

    expect(toExcelRows(job)).toEqual([
      toExcelRow(createResult({ fullName: 'Первый' })),
      toExcelRow(null),
      toExcelRow(createResult({ fullName: 'Третий' })),
    ])
  })

  it('emits an empty row for a document that has no result at all', () => {
    const documents = [createDocument('a'), createDocument('b')]
    const job = createJob(documents, [completedResult('a', createResult({ fullName: 'Первый' }))])

    expect(toExcelRows(job)).toEqual([
      toExcelRow(createResult({ fullName: 'Первый' })),
      toExcelRow(null),
    ])
  })

  it('emits an empty row for a completed result without an extraction result', () => {
    const documents = [createDocument('a')]
    const job = createJob(documents, [{ documentId: 'a', status: 'completed' }])

    expect(toExcelRows(job)).toEqual([toExcelRow(null)])
  })

  it('emits a single row when a document yields several results', () => {
    const documents = [createDocument('a')]
    const job = createJob(documents, [
      completedResult('a', createResult({ fullName: 'Первый' })),
      completedResult('a', createResult({ fullName: 'Дубликат' })),
    ])

    const rows = toExcelRows(job)

    expect(rows).toHaveLength(1)
    expect(rows[0]?.['ФИО']).toBe('Первый')
  })

  it('returns no rows for an empty batch', () => {
    expect(toExcelRows(createJob([], []))).toEqual([])
  })

  it('emits an empty row for every document when the whole batch failed', () => {
    const documents = [createDocument('a'), createDocument('b')]
    const job = createJob(documents, [failedResult('a'), failedResult('b')])

    expect(toExcelRows(job)).toEqual([toExcelRow(null), toExcelRow(null)])
  })

  it('preserves the order and the count of a very large batch', () => {
    const size = 500
    const documents = Array.from({ length: size }, (_, index) => createDocument(`d-${index}`))
    const results = Array.from({ length: size }, (_, index) =>
      index % 3 === 0
        ? failedResult(`d-${index}`)
        : completedResult(`d-${index}`, createResult({ fullName: `Пациент ${index}` })),
    )

    const rows = toExcelRows(createJob(documents, results))

    expect(rows).toHaveLength(size)
    expect(rows[0]?.['ФИО']).toBe('')
    expect(rows[1]?.['ФИО']).toBe('Пациент 1')
    expect(rows[size - 1]?.['ФИО']).toBe(`Пациент ${size - 1}`)
  })
})

describe('ExcelExportService job export', () => {
  const service = new ExcelExportService(new SheetJSExporter())

  /** Build a document with the given identifier. */
  function document(id: string): Document {
    return {
      id,
      image: {
        id: `img-${id}`,
        name: `${id}.png`,
        blob: new Blob(['pixels'], { type: 'image/png' }),
        width: 100,
        height: 100,
        mimeType: 'image/png',
      },
      status: 'uploaded',
    }
  }

  it('writes one row per job document and preserves the order', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [document('a'), document('b'), document('c')],
      status: 'completed',
      results: [
        {
          documentId: 'a',
          status: 'completed',
          extractionResult: makeExtractionResult({ fullName: 'A' }),
        },
        {
          documentId: 'b',
          status: 'failed',
          extractionResult: createUpstreamFailureResult('сбой'),
          errorMessage: 'сбой',
        },
        {
          documentId: 'c',
          status: 'completed',
          extractionResult: makeExtractionResult({ fullName: 'C' }),
        },
      ],
    }

    const rows = readRows(service.toArrayBufferFromJob(job))

    expect(rows).toHaveLength(4)
    expect(rows.slice(1).map((row) => row[0])).toEqual(['A', '', 'C'])
  })

  it('writes only the header for an empty job', () => {
    const rows = readRows(service.toArrayBufferFromJob({ documents: [], results: [] }))

    expect(rows).toEqual([[...EXCEL_COLUMNS]])
  })

  it('returns a Blob with the xlsx MIME type for a job', async () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [document('a')],
      status: 'completed',
      results: [
        {
          documentId: 'a',
          status: 'completed',
          extractionResult: makeExtractionResult({ fullName: 'A' }),
        },
      ],
    }

    const blob = service.toBlobFromJob(job)

    expect(blob).toBeInstanceOf(Blob)
    expect(blob.type).toBe(EXCEL_MIME_TYPE)
    expect(readRows(await blob.arrayBuffer())[1]?.[0]).toBe('A')
  })

  it('delegates job serialization to the injected exporter', () => {
    const exporter = new SheetJSExporter()
    const toArrayBufferSpy = vi.spyOn(exporter, 'toArrayBuffer')
    const injected = new ExcelExportService(exporter)
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [document('a')],
      status: 'completed',
      results: [],
    }

    injected.toArrayBufferFromJob(job)

    expect(toArrayBufferSpy).toHaveBeenCalledWith([toExcelRow(null)])
  })
})

describe('application services barrel', () => {
  it('re-exports the export service and the row mapper', () => {
    expect(typeof ExcelExportService).toBe('function')
    expect(typeof toExcelRow).toBe('function')
    expect(typeof toExcelRows).toBe('function')
  })
})
