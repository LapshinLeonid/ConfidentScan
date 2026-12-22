import { useEffect, useRef, useState } from 'react'

import {
  createMedicalParserServices,
  type MedicalParserServices,
} from '@/app/composition/createMedicalParserServices.ts'
import { useBatchState } from '@/app/state/useBatchState.ts'
import BatchProcessingPage from '@/presentation/pages/BatchProcessingPage/BatchProcessingPage.tsx'

/** Props of the {@link App} component. */
export interface AppProps {
  /**
   * Factory that builds the production service graph of the session.
   *
   * Defaults to {@link createMedicalParserServices}, so the production app
   * never depends on a test override. Tests may inject an explicit composition
   * with fake ports; the factory runs once per session and never per render.
   */
  readonly createServices?: () => MedicalParserServices
}

/**
 * Root component of the application.
 *
 * The component owns the session: it builds the service graph once (never per
 * render), drives the batch state with the session's processor, and releases the
 * worker when the app finally unmounts. The batch processing page is the main
 * screen: it receives the ready state controller and the export service through
 * props and never builds a concrete service itself.
 *
 * Args:
 *   props: Optional service-graph factory, primarily for tests.
 *
 * Returns:
 *   The rendered application.
 */
function App({ createServices = createMedicalParserServices }: AppProps = {}) {
  const [services] = useState(createServices)
  const controller = useBatchState({
    createDocuments: services.createDocuments,
    batchProcessor: services.batchProcessor,
  })
  useSessionLifecycle(services)

  return <BatchProcessingPage controller={controller} exportService={services.excelExportService} />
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
function useSessionLifecycle(services: MedicalParserServices): void {
  const mountedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      queueMicrotask(() => {
        if (!mountedRef.current) {
          void services.dispose()
        }
      })
    }
  }, [services])
}

export default App
