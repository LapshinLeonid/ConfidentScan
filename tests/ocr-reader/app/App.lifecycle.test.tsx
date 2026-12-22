// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from '../../../apps/ocr-reader/src/app/App.tsx'
import type { OcrReaderServices } from '../../../apps/ocr-reader/src/app/composition/createOcrReaderServices.ts'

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

vi.mock('../../../apps/ocr-reader/src/infrastructure/workers/createOCRWorker.ts', () => ({
  createOCRWorker: () => createOCRWorkerMock(),
}))

/** Build a test service graph whose release is observable. */
function makeServices(terminate: () => Promise<void>): OcrReaderServices {
  return {
    createTasks: () => Promise.resolve({ accepted: [], rejected: [] }),
    processTasks: () => Promise.resolve([]),
    initializeEngine: () => Promise.resolve(),
    terminate,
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

    expect(screen.getByTestId('reader-app')).toBeInTheDocument()
    // The composition is lazy: no worker is created at import or during render,
    // so the double-invoked StrictMode setup cannot leave two workers behind.
    expect(createOCRWorkerMock).not.toHaveBeenCalled()
  })

  it('releases the worker exactly once on final unmount, not on the StrictMode remount', async () => {
    const terminate = vi.fn(() => Promise.resolve())
    const { unmount } = render(
      <StrictMode>
        <App createServices={() => makeServices(terminate)} />
      </StrictMode>,
    )

    expect(screen.getByTestId('reader-app')).toBeInTheDocument()

    // StrictMode runs cleanup then setup again on the same instance; the
    // deferred release must be cancelled so the live session keeps its worker.
    await act(async () => {
      await Promise.resolve()
    })
    expect(terminate).not.toHaveBeenCalled()

    unmount()
    await act(async () => {
      await Promise.resolve()
    })
    expect(terminate).toHaveBeenCalledTimes(1)
  })
})
