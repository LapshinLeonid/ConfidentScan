import { useState, type Ref } from 'react'

import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'

import './ExportPanel.css'

/**
 * File name offered to the browser when the workbook is downloaded.
 *
 * The name is intentionally fixed and carries the `.xlsx` extension, so the
 * user always receives a single, predictably named workbook for the whole
 * batch.
 */
const DEFAULT_FILE_NAME = 'confidentscan-results.xlsx'

/**
 * Identifier of the hint that explains why the download action may be disabled.
 *
 * The hint is referenced by the button through `aria-describedby`, so the
 * reason is announced together with the button's name.
 */
const HINT_ID = 'export-panel-hint'

/**
 * Export operations the panel needs.
 *
 * The panel is narrowed to the single operation it uses, so any exporter that
 * can serialize a finished job is accepted and the panel never depends on the
 * concrete export service.
 */
export interface ExportOperations {
  /**
   * Serialize the aggregated results of a batch job into an `.xlsx` `Blob`.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are exported.
   *
   * Returns:
   *   A `Blob` carrying the `.xlsx` container, ready to be downloaded.
   */
  toBlobFromJob(job: Pick<ProcessingJob, 'documents' | 'results'>): Blob
}

/**
 * Props of the {@link ExportPanel} component.
 *
 * The component is purely presentational: it never runs OCR and never touches
 * the network. The results to export are provided by the caller through
 * {@link ExportPanelProps.job}, and the workbook is built in memory by the
 * injected {@link ExportPanelProps.exportService} when the user asks for it.
 */
export interface ExportPanelProps {
  /**
   * Optional ref to the download button.
   *
   * The page moves focus here once a run has produced exportable results, so
   * the next meaningful action is reachable without a manual tab.
   */
  readonly downloadButtonRef?: Ref<HTMLButtonElement>

  /**
   * Finished processing job whose results are exported, or `null` before any
   * results are available.
   */
  readonly job?: ProcessingJob | null

  /**
   * Name offered to the browser for the downloaded workbook.
   *
   * Defaults to {@link DEFAULT_FILE_NAME}. The value is only used as the
   * `download` attribute of the anchor, so the file still keeps the `.xlsx`
   * extension decided by the service.
   */
  readonly fileName?: string

  /**
   * Export operations used to build the workbook.
   *
   * Required and owned by the caller (the app-level composition root), so the
   * panel never builds a concrete export service itself; tests supply a fake
   * exporter.
   */
  readonly exportService: ExportOperations
}

/**
 * Presentational export panel.
 *
 * Renders a single «Скачать Excel» button that turns the results of the given
 * processing job into an `.xlsx` file and downloads it. The file is assembled
 * entirely in memory on the client: the panel performs no network request and
 * never sends the extracted data anywhere. The button stays disabled until the
 * job carries at least one result, so an unfinished or empty batch cannot be
 * exported.
 *
 * Every download creates a fresh object URL and revokes it again once the
 * anchor has been activated, so repeated exports do not leak object URLs.
 *
 * Args:
 *   props: Job, file name and export-service override described by
 *     {@link ExportPanelProps}.
 *
 * Returns:
 *   The rendered export panel.
 */
function ExportPanel({
  downloadButtonRef,
  job = null,
  fileName = DEFAULT_FILE_NAME,
  exportService,
}: ExportPanelProps) {
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const isExportReady = job !== null && job.results.length > 0

  const handleDownload = (): void => {
    if (job === null || job.results.length === 0) {
      return
    }

    try {
      const blob = exportService.toBlobFromJob(job)
      downloadBlob(blob, fileName)
      setErrorMessage(null)
    } catch {
      setErrorMessage('Не удалось сформировать Excel-файл')
    }
  }

  return (
    <section className="export-panel" aria-label="Экспорт результатов">
      <h2 className="export-panel__title">Экспорт результатов</h2>

      <button
        ref={downloadButtonRef}
        type="button"
        className="export-panel__download"
        data-testid="export-download"
        onClick={handleDownload}
        aria-describedby={HINT_ID}
        aria-disabled={!isExportReady}
        disabled={!isExportReady}
      >
        Скачать Excel
      </button>

      <p className="export-panel__hint" id={HINT_ID} data-empty={!isExportReady}>
        {isExportReady ? 'Готово к скачиванию' : 'Результаты появятся после завершения обработки'}
      </p>

      {errorMessage !== null && (
        <p className="export-panel__error" role="alert">
          {errorMessage}
        </p>
      )}
    </section>
  )
}

/**
 * Download a blob through a temporary anchor and free its object URL.
 *
 * A short-lived anchor is appended to the document, activated and removed
 * again; the object URL created for the blob is always revoked in a `finally`
 * block, so it is released even when the activation throws and repeated
 * downloads cannot leak URLs.
 *
 * Args:
 *   blob: Binary content to offer to the browser.
 *   fileName: Name the browser should suggest for the downloaded file.
 */
function downloadBlob(blob: Blob, fileName: string): void {
  const objectUrl = globalThis.URL.createObjectURL(blob)

  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = fileName
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.append(link)
    link.click()
    link.remove()
  } finally {
    globalThis.URL.revokeObjectURL(objectUrl)
  }
}

export default ExportPanel
