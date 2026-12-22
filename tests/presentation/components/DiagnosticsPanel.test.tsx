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

import {
  DIAGNOSTICS_MIME_TYPE,
  DiagnosticsService,
} from '@/application/services/DiagnosticsService.ts'
import type { PipelineDiagnosticsReport } from '@/domain/diagnostics/index.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import DiagnosticsPanel from '@/presentation/components/DiagnosticsPanel/DiagnosticsPanel.tsx'

/** Build a completed document with the given identifier. */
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

/** Build a finished job with the given documents. */
function makeJob(
  documents: readonly Document[] = [makeDocument('a')],
  preprocessingEnabled?: boolean,
): ProcessingJob {
  const job: ProcessingJob = {
    id: 'job-1',
    status: 'completed',
    documents,
    results: documents.map((document) => ({ documentId: document.id, status: 'completed' })),
  }

  return preprocessingEnabled === undefined ? job : { ...job, preprocessingEnabled }
}

/** A service stub whose `toBlobFromJob` is observable. */
interface ServiceStub {
  readonly service: DiagnosticsService
  readonly toBlobFromJob: Mock<(job: Pick<ProcessingJob, 'documents' | 'results'>) => Blob>
}

/** Build a diagnostics-service stub returning the given blob. */
function makeServiceStub(blob: Blob): ServiceStub {
  const toBlobFromJob = vi.fn<(job: Pick<ProcessingJob, 'documents' | 'results'>) => Blob>(
    () => blob,
  )
  return { service: { toBlobFromJob } as unknown as DiagnosticsService, toBlobFromJob }
}

/** Descriptors of the object-URL methods, restored after each test. */
let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined

let createObjectURLMock: Mock<(blob: Blob) => string>
let revokeObjectURLMock: Mock<(url: string) => void>
let clickSpy: MockInstance<() => void>

/** Install deterministic `URL` object-URL methods and an anchor-click spy. */
function installBrowserStubs(): void {
  let counter = 0
  createObjectURLMock = vi.fn<(blob: Blob) => string>(() => {
    counter += 1
    return `blob:diagnostics-${counter}`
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

beforeEach(() => {
  installBrowserStubs()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  restoreBrowserStubs()
})

/** Real diagnostics service for the checks that build a genuine report. */
const realDiagnosticsService = new DiagnosticsService()

describe('DiagnosticsPanel', () => {
  it('renders the panel with a disabled download button before any results', () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} />)

    expect(screen.getByRole('heading', { name: 'Диагностика обработки' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать диагностику' })).toBeDisabled()
    expect(screen.getByText('Диагностика появится после завершения обработки')).toBeInTheDocument()
  })

  it('keeps the button disabled while the job carries no documents', () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob([])} />)

    expect(screen.getByRole('button', { name: 'Скачать диагностику' })).toBeDisabled()
  })

  it('enables the button once the job has documents', () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)

    expect(screen.getByRole('button', { name: 'Скачать диагностику' })).toBeEnabled()
    expect(screen.getByText('Диагностический отчёт готов к скачиванию')).toBeInTheDocument()
  })

  it('exposes the download control through the regression test id', () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)

    expect(screen.getByTestId('diagnostics-download')).toBe(
      screen.getByRole('button', { name: 'Скачать диагностику' }),
    )
  })

  it('downloads the blob produced by the diagnostics service', async () => {
    const sentinel = new Blob(['report'], { type: DIAGNOSTICS_MIME_TYPE })
    const { service } = makeServiceStub(sentinel)

    render(<DiagnosticsPanel job={makeJob()} diagnosticsService={service} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(createObjectURLMock).toHaveBeenCalledWith(sentinel)
  })

  it('produces a UTF-8 text blob through the default service', async () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    const blob = lastExportedBlob()
    expect(blob.type).toBe(DIAGNOSTICS_MIME_TYPE)
    expect(await blob.text()).toContain('OCR DIAGNOSTICS')
  })

  it('reports the preprocessing mode recorded on the job', async () => {
    render(
      <DiagnosticsPanel
        diagnosticsService={realDiagnosticsService}
        job={makeJob([makeDocument('a')], false)}
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(await lastExportedBlob().text()).toContain('Preprocessing: disabled')
  })

  it('suggests a meaningful file name with the .txt extension', async () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('confidentscan-diagnostics.txt')
  })

  it('honours a custom file name', async () => {
    render(
      <DiagnosticsPanel
        diagnosticsService={realDiagnosticsService}
        job={makeJob()}
        fileName="диагностика.txt"
      />,
    )

    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('диагностика.txt')
  })

  it('passes the job to the diagnostics service', async () => {
    const job = makeJob()
    const { service, toBlobFromJob } = makeServiceStub(new Blob(['x']))

    render(<DiagnosticsPanel job={job} diagnosticsService={service} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(toBlobFromJob).toHaveBeenCalledWith(job)
  })

  it('revokes the object URL after the download', async () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(createObjectURLMock).toHaveBeenCalledOnce()
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:diagnostics-1')
  })

  it('reports a failure without creating an object URL or crashing', async () => {
    const failing = {
      toBlobFromJob: vi.fn(() => {
        throw new Error('Сервис недоступен')
      }),
    } as unknown as DiagnosticsService

    render(<DiagnosticsPanel job={makeJob()} diagnosticsService={failing} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Не удалось сформировать диагностический файл',
    )
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('does not perform network requests while exporting', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} job={makeJob()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Скачать диагностику' }))

    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('does not download when there are no documents', () => {
    const { service, toBlobFromJob } = makeServiceStub(new Blob(['x']))

    render(<DiagnosticsPanel job={makeJob([])} diagnosticsService={service} />)

    const button = screen.getByRole('button', { name: 'Скачать диагностику' })
    expect(button).toBeDisabled()
    expect(toBlobFromJob).not.toHaveBeenCalled()
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('summarizes a pipeline diagnostic report when one is provided', () => {
    const report: PipelineDiagnosticsReport = {
      applicationVersion: '1.0.0',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      models: [{ role: 'detector', id: 'det.onnx', sha256: 'a'.repeat(64), byteLength: 10 }],
      dictionary: { size: 163, useSpaceChar: true, sha256: 'b'.repeat(64) },
      stages: [
        {
          stage: 'detection',
          durationMs: 2.5,
          inputs: [],
          outputs: [],
          regionCount: 3,
          regions: [],
          crops: [],
          warnings: [],
          errors: [],
        },
      ],
      warnings: [],
      errors: [],
    }

    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} pipelineReport={report} />)

    expect(screen.getByTestId('diagnostics-pipeline')).toBeInTheDocument()
    expect(screen.getByTestId('diagnostics-model-detector')).toHaveTextContent('det.onnx')
    expect(screen.getByTestId('diagnostics-dictionary')).toHaveTextContent('163')
    expect(screen.getByTestId('diagnostics-stage-detection')).toHaveTextContent('областей 3')
  })

  it('renders no pipeline summary when no report is provided', () => {
    render(<DiagnosticsPanel diagnosticsService={realDiagnosticsService} />)

    expect(screen.queryByTestId('diagnostics-pipeline')).not.toBeInTheDocument()
  })
})
