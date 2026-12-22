// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest'

import { ExcelExportService } from '@/application/services/ExcelExportService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob, ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'
import type { ExtractionValues } from '@/domain/extraction/index.ts'
import { EXCEL_MIME_TYPE, SheetJSExporter } from '@/infrastructure/excel/index.ts'
import ExportPanel from '@/presentation/components/ExportPanel/ExportPanel.tsx'
import { makeExtractionResult } from '../../helpers/extractionResultFixtures.ts'

/** Build a document with a default identifier, overridable per field. */
function makeDocument(id: string): Document {
  return {
    id,
    image: {
      id: `img-${id}`,
      name: `${id}.png`,
      blob: new Blob(['png'], { type: 'image/png' }),
      width: 800,
      height: 600,
      mimeType: 'image/png',
    },
    status: 'completed',
  }
}

/** Build a `completed` result for the given document. */
function completedResult(
  documentId: string,
  overrides: Partial<ExtractionValues> = {},
): ProcessingJobResult {
  return {
    documentId,
    status: 'completed',
    extractionResult: makeExtractionResult({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Анамнез заболевания',
      inpatientDays: 7,
      atrialFibrillationType: 'Пароксизмальная',
      ...overrides,
    }),
  }
}

/** Build a finished job with two documents, overridable per field. */
function makeJob(overrides: Partial<ProcessingJob> = {}): ProcessingJob {
  return {
    id: 'job-1',
    status: 'completed',
    documents: [makeDocument('a'), makeDocument('b')],
    results: [completedResult('a'), completedResult('b')],
    ...overrides,
  }
}

/** A service stub whose `toBlobFromJob` is observable. */
interface ServiceStub {
  readonly service: ExcelExportService
  readonly toBlobFromJob: Mock<(job: Pick<ProcessingJob, 'documents' | 'results'>) => Blob>
}

/** Build an export-service stub returning the given blob. */
function makeServiceStub(blob: Blob): ServiceStub {
  const toBlobFromJob = vi.fn<(job: Pick<ProcessingJob, 'documents' | 'results'>) => Blob>(
    () => blob,
  )
  return { service: { toBlobFromJob } as unknown as ExcelExportService, toBlobFromJob }
}

/** Descriptors of the object-URL methods, restored after each test. */
let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined

/** Object URL returned for the n-th `createObjectURL` call. */
let createObjectURLMock: Mock<(blob: Blob) => string>
let revokeObjectURLMock: Mock<(url: string) => void>
let clickSpy: MockInstance<() => void>

/** Install deterministic `URL` object-URL methods and an anchor-click spy. */
function installBrowserStubs(): void {
  let counter = 0
  createObjectURLMock = vi.fn<(blob: Blob) => string>(() => {
    counter += 1
    return `blob:export-${counter}`
  })
  revokeObjectURLMock = vi.fn<(url: string) => void>()

  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    value: createObjectURLMock,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: revokeObjectURLMock,
    configurable: true,
    writable: true,
  })

  // jsdom does not implement navigation, so the anchor activation is mocked.
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
}

/** Restore the browser globals touched by {@link installBrowserStubs}. */
function restoreBrowserStubs(): void {
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL')
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL')
  }
}

/** The blob handed to the most recent `createObjectURL` call. */
function lastExportedBlob(): Blob {
  const call = createObjectURLMock.mock.calls.at(-1)
  if (!call) {
    throw new Error('createObjectURL was not called')
  }
  return call[0]
}

/** Local ZIP signature (`PK\x03\x04`) that every `.xlsx` container starts with. */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04]

/** First four bytes of a blob, used to recognize the ZIP container. */
async function readSignature(blob: Blob): Promise<number[]> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return [...bytes.slice(0, ZIP_SIGNATURE.length)]
}

beforeEach(() => {
  installBrowserStubs()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  restoreBrowserStubs()
})

/** Real SheetJS-backed export service for the integration-style checks. */
const realExportService = new ExcelExportService(new SheetJSExporter())

describe('ExportPanel', () => {
  it('renders the panel with a disabled download button before any results', () => {
    render(<ExportPanel exportService={realExportService} />)

    expect(screen.getByRole('heading', { name: 'Экспорт результатов' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeDisabled()
    expect(screen.getByText('Результаты появятся после завершения обработки')).toBeInTheDocument()
  })

  it('keeps the button disabled while the job carries no results', () => {
    const job = makeJob({ documents: [], results: [] })

    render(<ExportPanel exportService={realExportService} job={job} />)

    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeDisabled()
  })

  it('enables the button once the job has results', () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)

    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled()
    expect(screen.getByText('Готово к скачиванию')).toBeInTheDocument()
  })

  it('describes the download button with the hint that explains its state', () => {
    render(<ExportPanel exportService={realExportService} />)

    const button = screen.getByRole('button', { name: 'Скачать Excel' })
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).not.toBeNull()

    const hint = document.getElementById(describedBy ?? '')
    expect(hint).toHaveTextContent('Результаты появятся после завершения обработки')
  })

  it('exposes the download availability through aria-disabled', () => {
    const { rerender } = render(<ExportPanel exportService={realExportService} />)
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )

    rerender(<ExportPanel exportService={realExportService} job={makeJob()} />)
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toHaveAttribute(
      'aria-disabled',
      'false',
    )
  })

  it('exposes the download control through the regression test id', () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)

    expect(screen.getByTestId('export-download')).toBe(
      screen.getByRole('button', { name: 'Скачать Excel' }),
    )
  })

  it('downloads the blob produced by the export service', async () => {
    const sentinel = new Blob(['payload'], { type: EXCEL_MIME_TYPE })
    const { service } = makeServiceStub(sentinel)

    render(<ExportPanel job={makeJob()} exportService={service} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(createObjectURLMock).toHaveBeenCalledWith(sentinel)
  })

  it('produces a valid .xlsx container through the default service', async () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    const blob = lastExportedBlob()
    expect(blob.type).toBe(EXCEL_MIME_TYPE)
    expect(await readSignature(blob)).toEqual(ZIP_SIGNATURE)
  })

  it('exports a batch in which one document failed', async () => {
    const job = makeJob({
      documents: [makeDocument('a'), makeDocument('b')],
      results: [
        completedResult('a'),
        { documentId: 'b', status: 'failed', errorMessage: 'Ошибка распознавания' },
      ],
    })

    render(<ExportPanel exportService={realExportService} job={job} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    // A partially failed batch is still exportable: the failed document keeps
    // its (empty) row so the workbook contains one row per document.
    expect(createObjectURLMock).toHaveBeenCalledOnce()
    expect(await readSignature(lastExportedBlob())).toEqual(ZIP_SIGNATURE)
  })

  it('suggests a meaningful file name with the .xlsx extension', async () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('confidentscan-results.xlsx')
    expect(anchor.download.endsWith('.xlsx')).toBe(true)
  })

  it('honours a custom file name', async () => {
    render(
      <ExportPanel exportService={realExportService} job={makeJob()} fileName="выписки.xlsx" />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('выписки.xlsx')
  })

  it('passes the job to the export service', async () => {
    const job = makeJob()
    const { service, toBlobFromJob } = makeServiceStub(new Blob(['x'], { type: EXCEL_MIME_TYPE }))

    render(<ExportPanel job={job} exportService={service} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(toBlobFromJob).toHaveBeenCalledWith(job)
  })

  it('revokes the object URL after the download', async () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(createObjectURLMock).toHaveBeenCalledOnce()
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:export-1')
  })

  it('creates and revokes a fresh object URL on every repeated download', async () => {
    render(<ExportPanel exportService={realExportService} job={makeJob()} />)
    const button = screen.getByRole('button', { name: 'Скачать Excel' })

    await userEvent.click(button)
    await userEvent.click(button)
    await userEvent.click(button)

    expect(createObjectURLMock).toHaveBeenCalledTimes(3)
    expect(revokeObjectURLMock.mock.calls.map((call) => call[0])).toEqual([
      'blob:export-1',
      'blob:export-2',
      'blob:export-3',
    ])
  })

  it('reports a failure without creating an object URL or crashing', async () => {
    const failing = {
      toBlobFromJob: vi.fn(() => {
        throw new Error('Сервис недоступен')
      }),
    } as unknown as ExcelExportService

    render(<ExportPanel job={makeJob()} exportService={failing} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось сформировать Excel-файл')
    expect(createObjectURLMock).not.toHaveBeenCalled()
    expect(revokeObjectURLMock).not.toHaveBeenCalled()
  })

  it('does not perform network requests while exporting', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    render(<ExportPanel exportService={realExportService} job={makeJob()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('does not download when there are no results', () => {
    const { service, toBlobFromJob } = makeServiceStub(new Blob(['x']))

    render(<ExportPanel exportService={service} />)

    const button = screen.getByRole('button', { name: 'Скачать Excel' })
    expect(button).toBeDisabled()
    expect(toBlobFromJob).not.toHaveBeenCalled()
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })
})
