/**
 * Diagnostic page entrypoint of the isolated detector probe.
 *
 * The page is a static, unlisted diagnostic surface shipped inside the normal
 * application build. It contains only a file input for Playwright and this
 * external module script: no React, no application component, no link from the
 * main SPA and no import of the application's worker protocol. The script reads
 * the selected files, decodes each original once to learn its dimensions and
 * hands the untouched bytes to the dedicated diagnostic worker.
 *
 * The recognised text never reaches the console or the browser storage: the
 * whole result is only returned from {@link window.runDetectorProbe} to the
 * caller, which in the diagnostic workflow is a Playwright evaluation.
 */

import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'
import type {
  DetectorProbeDocumentResult,
  DetectorProbeImageInput,
  DetectorProbeWorkerRequest,
  DetectorProbeWorkerResponse,
} from './detector-probe.worker.ts'

/** Identifier of the file input the page exposes to Playwright. */
export const DETECTOR_PROBE_FILE_INPUT_ID = 'detector-probe-files'

/** Marker set on `window` once the probe page is ready to accept a run. */
export const DETECTOR_PROBE_READY_MARKER = 'detector-probe-ready'

/** Stable marker carried by a successful probe result. */
export const DETECTOR_PROBE_RESULT_MARKER = 'detector-probe-result'

/** Diagnostic result returned by {@link window.runDetectorProbe}. */
export interface DetectorProbeResult {
  /** Readiness/identity marker of the probe page. */
  readonly marker: string

  /** Build-time application version (`APP_VERSION`). */
  readonly appVersion: string

  /** Build-time application commit (`APP_COMMIT`). */
  readonly appCommit: string

  /** Per-document diagnostic results, in selection order. */
  readonly documents: readonly DetectorProbeDocumentResult[]
}

declare global {
  interface Window {
    /** Set to `true` once the probe page has wired its runner. */
    __DETECTOR_PROBE_READY__?: boolean

    /** Readiness marker of the probe page. */
    __DETECTOR_PROBE_MARKER__?: string

    /**
     * Run the probe over the files selected in the page's file input.
     *
     * Returns:
     *   A promise resolving to the diagnostic result, or rejecting with a
     *   human-readable reason when the input is empty or the worker fails.
     */
    runDetectorProbe?: () => Promise<DetectorProbeResult>
  }
}

/**
 * Read the intrinsic dimensions of an original upload.
 *
 * The image is decoded once to learn its size; the returned bitmap is closed
 * immediately and the original bytes are never re-encoded.
 *
 * Args:
 *   blob: Original bytes of the upload.
 *
 * Returns:
 *   The intrinsic width and height in pixels.
 */
async function readImageDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(blob)
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

/**
 * Build the worker input from the files currently selected in the page.
 *
 * Each file is passed to the worker as its original `File` (a `Blob`) without
 * any re-encoding, so the diagnostic worker recognizes exactly the bytes the
 * user selected.
 *
 * Returns:
 *   The original uploads, in selection order.
 *
 * Raises:
 *   Error: When the file input is missing or no file has been selected.
 */
async function readSelectedImages(): Promise<DetectorProbeImageInput[]> {
  const input = document.getElementById(DETECTOR_PROBE_FILE_INPUT_ID)
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`The probe page has no file input named '${DETECTOR_PROBE_FILE_INPUT_ID}'`)
  }

  const files = input.files
  if (!files || files.length === 0) {
    throw new Error('The probe page has no selected files')
  }

  const images: DetectorProbeImageInput[] = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files.item(index)
    if (!file) {
      continue
    }
    const { width, height } = await readImageDimensions(file)
    images.push({
      id: `detector-probe-${index}`,
      name: file.name,
      mimeType: file.type === '' ? 'application/octet-stream' : file.type,
      width,
      height,
      blob: file,
    })
  }

  if (images.length === 0) {
    throw new Error('The probe page has no readable files')
  }

  return images
}

/**
 * Run the diagnostic worker over the selected files.
 *
 * Args:
 *   images: Original uploads to probe, in selection order.
 *
 * Returns:
 *   The per-document diagnostic results.
 *
 * Raises:
 *   Error: When the worker reports a failure or fails to load.
 */
function runProbeWorker(
  images: readonly DetectorProbeImageInput[],
): Promise<{ documents: readonly DetectorProbeDocumentResult[] }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./detector-probe.worker.ts', import.meta.url), {
      type: 'module',
    })

    worker.addEventListener('message', (event: MessageEvent<DetectorProbeWorkerResponse>) => {
      const response = event.data
      worker.terminate()
      if (response.type === 'result') {
        resolve({ documents: response.documents })
      } else {
        reject(new Error(response.message))
      }
    })

    worker.addEventListener('error', (event) => {
      worker.terminate()
      reject(new Error(event.message === '' ? 'The probe worker failed' : event.message))
    })

    const request: DetectorProbeWorkerRequest = { type: 'run', images }
    worker.postMessage(request)
  })
}

/**
 * Run the detector probe over the files selected in the page.
 *
 * Returns:
 *   A promise resolving to the diagnostic result, including the readiness
 *   marker, the build version, the build commit and the per-document results.
 */
async function runDetectorProbe(): Promise<DetectorProbeResult> {
  const images = await readSelectedImages()
  const { documents } = await runProbeWorker(images)
  return {
    marker: DETECTOR_PROBE_RESULT_MARKER,
    appVersion: APP_VERSION,
    appCommit: APP_COMMIT,
    documents,
  }
}

window.__DETECTOR_PROBE_MARKER__ = DETECTOR_PROBE_READY_MARKER
window.runDetectorProbe = runDetectorProbe
window.__DETECTOR_PROBE_READY__ = true
