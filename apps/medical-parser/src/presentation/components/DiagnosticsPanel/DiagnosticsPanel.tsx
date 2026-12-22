import { useState, type Ref } from 'react'

import type {
  PipelineDiagnosticsReport,
  PipelineStageDiagnostics,
} from '@/domain/diagnostics/index.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'

import './DiagnosticsPanel.css'

/**
 * File name offered to the browser when the diagnostic report is downloaded.
 *
 * The name is intentionally fixed and carries the `.txt` extension, so the
 * user always receives a single, predictably named report for the whole batch.
 */
const DEFAULT_FILE_NAME = 'confidentscan-diagnostics.txt'

/**
 * Identifier of the hint that explains why the download action may be disabled.
 *
 * The hint is referenced by the button through `aria-describedby`, so the
 * reason is announced together with the button's name.
 */
const HINT_ID = 'diagnostics-panel-hint'

/**
 * Diagnostics operations the panel needs.
 *
 * The panel is narrowed to the single operation it uses, so any service that
 * can render the report of a finished job is accepted and the panel never
 * depends on the concrete diagnostics service.
 */
export interface DiagnosticsOperations {
  /**
   * Build and render the report of a finished job as a `Blob`.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are described.
   *
   * Returns:
   *   A diagnostics `Blob` ready to be downloaded.
   */
  toBlobFromJob(
    job: Pick<ProcessingJob, 'documents' | 'results' | 'preprocessingEnabled' | 'layoutMode'>,
  ): Blob
}

/**
 * Props of the {@link DiagnosticsPanel} component.
 *
 * The component is purely presentational: it never runs OCR and never touches
 * the network. The report is assembled in memory by the injected
 * {@link DiagnosticsPanelProps.diagnosticsService} when the user asks for it.
 */
export interface DiagnosticsPanelProps {
  /**
   * Optional ref to the download button.
   *
   * The page may use it to move focus onto the diagnostic action once a run has
   * produced results.
   */
  readonly downloadButtonRef?: Ref<HTMLButtonElement>

  /**
   * Finished processing job whose diagnostics are described, or `null` before
   * any results are available.
   */
  readonly job?: ProcessingJob | null

  /**
   * Name offered to the browser for the downloaded report.
   *
   * Defaults to {@link DEFAULT_FILE_NAME}.
   */
  readonly fileName?: string

  /**
   * Diagnostics operations used to build the report.
   *
   * Required and owned by the caller (the app-level composition root), so the
   * panel never builds a concrete diagnostics service itself; tests supply a
   * fake service.
   */
  readonly diagnosticsService: DiagnosticsOperations

  /**
   * Pipeline diagnostic report of the last PaddleOCR run, or `null`.
   *
   * When provided, the panel shows a compact summary of the per-stage pipeline
   * diagnostics (models, dictionary, stage durations, regions, crops, warnings
   * and errors). The report carries no recognized text, so the summary is safe
   * to display. It is optional because the report is only produced when the
   * pipeline diagnostic sink is enabled.
   */
  readonly pipelineReport?: PipelineDiagnosticsReport | null
}

/**
 * Presentational panel that downloads the diagnostic report of a batch.
 *
 * Renders a single «Скачать диагностику» button that turns the retained data of
 * the given processing job into a UTF-8 `.txt` report and downloads it. The
 * report is assembled entirely in memory on the client: the panel performs no
 * network request and never sends images, recognized text or extracted values
 * anywhere. The button stays disabled until the job carries at least one
 * document, so an unfinished or empty batch cannot be diagnosed.
 *
 * A failure while building the report is reported inline and never affects the
 * Excel export, which is produced independently by its own panel.
 *
 * Args:
 *   props: Job, file name and diagnostics-service override described by
 *     {@link DiagnosticsPanelProps}.
 *
 * Returns:
 *   The rendered diagnostics panel.
 */
function DiagnosticsPanel({
  downloadButtonRef,
  job = null,
  fileName = DEFAULT_FILE_NAME,
  diagnosticsService,
  pipelineReport = null,
}: DiagnosticsPanelProps) {
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const isExportReady = job !== null && job.documents.length > 0

  const handleDownload = (): void => {
    if (job === null || job.documents.length === 0) {
      return
    }

    try {
      const blob = diagnosticsService.toBlobFromJob(job)
      downloadBlob(blob, fileName)
      setErrorMessage(null)
    } catch {
      setErrorMessage('Не удалось сформировать диагностический файл')
    }
  }

  return (
    <section className="diagnostics-panel" aria-label="Диагностика обработки">
      <h2 className="diagnostics-panel__title">Диагностика обработки</h2>

      <button
        ref={downloadButtonRef}
        type="button"
        className="diagnostics-panel__download"
        data-testid="diagnostics-download"
        onClick={handleDownload}
        aria-describedby={HINT_ID}
        aria-disabled={!isExportReady}
        disabled={!isExportReady}
      >
        Скачать диагностику
      </button>

      <p className="diagnostics-panel__hint" id={HINT_ID} data-empty={!isExportReady}>
        {isExportReady
          ? 'Диагностический отчёт готов к скачиванию'
          : 'Диагностика появится после завершения обработки'}
      </p>

      {errorMessage !== null && (
        <p className="diagnostics-panel__error" role="alert">
          {errorMessage}
        </p>
      )}

      {pipelineReport !== null && <PipelineSummary report={pipelineReport} />}
    </section>
  )
}

/**
 * Compact, presentational summary of a PaddleOCR pipeline diagnostic report.
 *
 * The summary lists the model identities, the dictionary size, every stage
 * with its duration, region and crop counts, and the run-level warnings and
 * errors. It never shows recognized text, which the report does not carry.
 *
 * Args:
 *   props: The report to summarize.
 *
 * Returns:
 *   The rendered summary.
 */
function PipelineSummary({ report }: { readonly report: PipelineDiagnosticsReport }) {
  return (
    <section
      className="diagnostics-panel__pipeline"
      aria-label="Диагностика пайплайна PaddleOCR"
      data-testid="diagnostics-pipeline"
    >
      <h3 className="diagnostics-panel__pipeline-title">Пайплайн PaddleOCR</h3>

      <ul className="diagnostics-panel__models">
        {report.models.map((model) => (
          <li key={model.role} data-testid={`diagnostics-model-${model.role}`}>
            {model.role}: {model.id}
            {model.sha256 !== null && <> (sha256 {model.sha256.slice(0, 12)}…)</>}
          </li>
        ))}
      </ul>

      {report.dictionary !== null && (
        <p className="diagnostics-panel__dictionary" data-testid="diagnostics-dictionary">
          Словарь: {report.dictionary.size} символов
          {report.dictionary.useSpaceChar ? ', с пробелом' : ''}
        </p>
      )}

      <ol className="diagnostics-panel__stages">
        {report.stages.map((stage) => (
          <li key={stage.stage} data-testid={`diagnostics-stage-${stage.stage}`}>
            <StageSummary stage={stage} />
          </li>
        ))}
      </ol>

      {report.warnings.length > 0 && (
        <p className="diagnostics-panel__warning" role="status">
          Предупреждения: {report.warnings.length}
        </p>
      )}
      {report.errors.length > 0 && (
        <p className="diagnostics-panel__error" role="alert">
          Ошибки: {report.errors.length}
        </p>
      )}
    </section>
  )
}

/** Render one pipeline stage as a single summary line. */
function StageSummary({ stage }: { readonly stage: PipelineStageDiagnostics }) {
  return (
    <>
      <strong>{stage.stage}</strong>: {stage.durationMs.toFixed(1)} мс, областей {stage.regionCount}
      , кропов {stage.crops.length}
    </>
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

export default DiagnosticsPanel
