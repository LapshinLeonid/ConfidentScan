// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { MedicalParserServices } from '@/app/composition/createMedicalParserServices.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { ExcelExportService } from '@/application/services/ExcelExportService.ts'
import type { BatchProcessor } from '@/application/services/BatchProcessingService.ts'
import App from '@/app/App.tsx'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'

/**
 * Focused lifecycle coverage of the app-level session.
 *
 * The app owns the service graph and the worker's final release. These checks
 * verify that React StrictMode's simulated unmount does not tear down the live
 * session, that no worker is created eagerly (so the double-invoked StrictMode
 * setup cannot leave two workers), and that the worker is released exactly once
 * when the app finally unmounts.
 */

const { createOCRWorkerMock } = vi.hoisted(() => ({ createOCRWorkerMock: vi.fn<() => Worker>() }))

vi.mock('@/infrastructure/workers/createOCRWorker.ts', () => ({
  createOCRWorker: () => createOCRWorkerMock(),
}))

/** A completed, empty job, enough to settle a run. */
function emptyJob(): ProcessingJob {
  return { id: 'job-1', documents: [], status: 'completed', results: [] }
}

/** Build a test service graph whose dispose is observable. */
function makeServices(dispose: () => Promise<void>): MedicalParserServices {
  const batchProcessor: BatchProcessor = {
    process: () => Promise.resolve(emptyJob()),
    cancel: () => undefined,
  }

  return {
    createDocuments: () => Promise.resolve({ documents: [], rejected: [] }),
    batchProcessor,
    loadEngine: () => Promise.resolve(),
    dispose,
    excelExportService: new ExcelExportService({
      toArrayBuffer: () => new ArrayBuffer(0),
      toBlob: () => new Blob([]),
    }),
    diagnosticsService: new DiagnosticsService(),
  }
}

beforeEach(() => {
  createOCRWorkerMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('App session lifecycle', () => {
  it('creates no worker while StrictMode double-invokes the session setup', () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    expect(screen.getByTestId('batch-processing-page')).toBeInTheDocument()
    // The composition is lazy: no worker is created at import or during render,
    // so the double-invoked StrictMode setup cannot leave two workers behind.
    expect(createOCRWorkerMock).not.toHaveBeenCalled()
  })

  it('releases the worker exactly once on final unmount, not on the StrictMode remount', async () => {
    const dispose = vi.fn(() => Promise.resolve())
    const { unmount } = render(
      <StrictMode>
        <App createServices={() => makeServices(dispose)} />
      </StrictMode>,
    )

    expect(screen.getByTestId('batch-processing-page')).toBeInTheDocument()

    // StrictMode runs cleanup then setup again on the same instance; the
    // deferred release must be cancelled so the live session keeps its worker.
    await act(async () => {
      await Promise.resolve()
    })
    expect(dispose).not.toHaveBeenCalled()

    unmount()
    await act(async () => {
      await Promise.resolve()
    })
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
