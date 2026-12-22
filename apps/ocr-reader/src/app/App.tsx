import { useEffect, useRef, useState } from 'react'

import {
  createOcrReaderServices,
  type OcrReaderServices,
} from './composition/createOcrReaderServices.ts'
import { createReaderResultExporter } from '../infrastructure/excel/readerXlsxExport.ts'
import ReaderPage from '../presentation/pages/ReaderPage/ReaderPage.tsx'
import { useReaderState } from './state/useReaderState.ts'

/** Props of the {@link App} component. */
export interface AppProps {
  /**
   * Factory that builds the production service graph of the session.
   *
   * Defaults to {@link createOcrReaderServices}, so the production app never
   * depends on a test override. Tests may inject an explicit composition with
   * fake ports; the factory runs once per session and never per render.
   */
  readonly createServices?: () => OcrReaderServices
}

/**
 * Root component of the OCR Reader.
 *
 * The component owns the session: it builds the service graph once (never per
 * render), drives the reader state with the session's upload and recognition
 * services, and releases the worker when the app finally unmounts. The reader
 * page receives the ready state controller through props and never builds a
 * concrete service itself, so the root component never reaches into the
 * neighbouring Medical Parser application.
 *
 * Args:
 *   props: Optional service-graph factory, primarily for tests.
 *
 * Returns:
 *   The rendered application.
 */
function App({ createServices = createOcrReaderServices }: AppProps = {}) {
  const [services] = useState(createServices)
  const [exportService] = useState(createReaderResultExporter)
  const controller = useReaderState({
    createTasks: services.createTasks,
    recognition: services,
  })
  useSessionLifecycle(services)

  return <ReaderPage controller={controller} exportService={exportService} />
}

/**
 * Release the session's worker when the app finally unmounts.
 *
 * The release is deferred to a microtask so React StrictMode's simulated
 * unmount — which is immediately followed by a re-setup of the same component
 * instance — does not tear down the worker the remounted session keeps using.
 * A real unmount leaves the deferred release in place, so the worker is
 * released exactly once, whether or not a batch ever ran.
 *
 * Args:
 *   services: Service graph whose worker must be released.
 */
function useSessionLifecycle(services: OcrReaderServices): void {
  const mountedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      queueMicrotask(() => {
        if (!mountedRef.current) {
          void services.terminate()
        }
      })
    }
  }, [services])
}

export default App
