import { describe, expect, it, vi } from 'vitest'

import type { ExcelExporter } from '@/application/ports/ExcelExporter.ts'
import { ExcelExportService, toExcelRow } from '@/application/services/ExcelExportService.ts'
import type { ExcelRow } from '@/domain/extraction/ExcelRow.ts'
import type { ExtractionValues } from '@/domain/extraction/ExtractionValues.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import { makeExtractionResult } from '../../helpers/extractionResultFixtures.ts'

/**
 * Application unit coverage of {@link ExcelExportService} through its port.
 *
 * The service is driven with a fake {@link ExcelExporter}, so this suite never
 * imports the SheetJS implementation and never touches a Web Worker. It checks
 * the pure mapping contract: the exporter receives exactly the rows the service
 * maps from the extraction results, in the same order.
 */

/** A flat extraction projection with the given full name. */
function createResult(fullName: string): ExtractionValues {
  return {
    fullName,
    medicalHistory: 'Анамнез заболевания',
    inpatientDays: 7,
    atrialFibrillationType: 'Пароксизмальная',
  }
}

/** A fake exporter that records the rows it receives. */
function createFakeExporter(): {
  readonly exporter: ExcelExporter
  readonly received: ExcelRow[][]
  readonly arrayBuffer: ArrayBuffer
  readonly blob: Blob
} {
  const received: ExcelRow[][] = []
  const arrayBuffer = new ArrayBuffer(8)
  const blob = new Blob(['xlsx'])
  return {
    exporter: {
      toArrayBuffer: (rows) => {
        received.push([...rows])
        return arrayBuffer
      },
      toBlob: (rows) => {
        received.push([...rows])
        return blob
      },
    },
    received,
    arrayBuffer,
    blob,
  }
}

describe('ExcelExportService with a fake exporter port', () => {
  it('hands the mapped rows to the injected exporter without touching SheetJS or a Worker', () => {
    const { exporter, received, arrayBuffer } = createFakeExporter()
    const service = new ExcelExportService(exporter)

    const buffer = service.toArrayBuffer([createResult('A'), null, createResult('C')])

    expect(buffer).toBe(arrayBuffer)
    expect(received).toEqual([
      [toExcelRow(createResult('A')), toExcelRow(null), toExcelRow(createResult('C'))],
    ])
    // The mapping is a pure projection: the failed entry keeps an empty row.
    expect(received[0]?.[1]).toEqual({
      ФИО: '',
      'История болезни': '',
      'Количество дней в стационаре': null,
      'Вид фибрилляции предсердий': '',
    })
  })

  it('maps every document of a job to exactly one row for the exporter', () => {
    const { exporter, received, blob } = createFakeExporter()
    const service = new ExcelExportService(exporter)
    const job: ProcessingJob = {
      id: 'job-1',
      status: 'completed',
      documents: [
        { id: 'a', image: imageSource('a'), status: 'completed' },
        { id: 'b', image: imageSource('b'), status: 'failed' },
      ],
      results: [
        {
          documentId: 'a',
          status: 'completed',
          extractionResult: makeExtractionResult(createResult('A')),
        },
        { documentId: 'b', status: 'failed', errorMessage: 'boom' },
      ],
    }

    const result = service.toBlobFromJob(job)

    expect(result).toBe(blob)
    expect(received).toEqual([[toExcelRow(createResult('A')), toExcelRow(null)]])
  })

  it('never constructs a Worker while exporting through the port', () => {
    const workerSpy = vi.fn()
    vi.stubGlobal('Worker', workerSpy)
    const { exporter } = createFakeExporter()

    new ExcelExportService(exporter).toBlob([createResult('A')])

    expect(workerSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

/** Build a minimal image source for the job fixture. */
function imageSource(id: string) {
  return {
    id: `img-${id}`,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: 10,
    height: 10,
    mimeType: 'image/png',
  }
}
