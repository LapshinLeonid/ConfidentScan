import { buildDocumentDiagnostics } from '@/application/services/diagnostics/DocumentDiagnosticsBuilder.ts'
import { renderReport } from '@/application/services/diagnostics/rendering/DiagnosticsReportRenderer.ts'
import { DEFAULT_LAYOUT_MODE, type LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { ProcessingJob, ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'
import type { DiagnosticsReport } from '@/domain/diagnostics/index.ts'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'

/** MIME type of the diagnostic report, with an explicit UTF-8 charset. */
export const DIAGNOSTICS_MIME_TYPE = 'text/plain;charset=utf-8'

/** Options that tune how a {@link DiagnosticsService} is built. */
export interface DiagnosticsServiceOptions {
  /**
   * Version reported in the header of the report.
   *
   * Defaults to the build-time {@link APP_VERSION}. The override exists so
   * tests can pin a stable value.
   */
  readonly applicationVersion?: string

  /**
   * Commit (or build identifier) reported in the header of the report.
   *
   * Defaults to the build-time {@link APP_COMMIT}. The override exists so tests
   * can pin a stable value.
   */
  readonly applicationCommit?: string

  /**
   * Preprocessing mode reported when the job does not carry one.
   *
   * Defaults to `true`, the mode used before the setting was recorded on a
   * job. The override exists so a caller can pin the mode explicitly when the
   * job does not describe it.
   */
  readonly preprocessingEnabled?: boolean

  /**
   * Layout mode reported when the job does not carry one.
   *
   * Defaults to {@link DEFAULT_LAYOUT_MODE}, the mode used before the setting
   * was recorded on a job. The override exists so a caller can pin the mode
   * explicitly when the job does not describe it.
   */
  readonly layoutMode?: LayoutMode

  /**
   * Clock used to stamp the report.
   *
   * Defaults to the system clock. The override exists so tests can pin a
   * stable processing date.
   */
  readonly now?: () => Date
}

/**
 * Assemble the diagnostic report of a finished batch.
 *
 * The service turns a {@link ProcessingJob} into a structured
 * {@link DiagnosticsReport} and renders it as a human-readable UTF-8 text file.
 * It reads only the data the pipeline already retained on the job — the OCR
 * result, the sections, the extraction results and their detail snapshots — so
 * collecting diagnostics never runs the extractors again and never changes the
 * recognition or extraction outcome.
 *
 * The service is a facade: building the structured report is delegated to the
 * document diagnostics builders and rendering the text to the report renderer,
 * which receives only the ready report. The service itself only wires the two
 * together and exposes the public operations.
 *
 * Every document of the job is described, in processing order, including the
 * ones that failed: a document that never produced an OCR result still yields
 * an entry with its failure reason, so a report shows exactly where the
 * pipeline stopped. The service performs no I/O and no network request: the
 * text is built entirely in memory and returned as a string or a `Blob`.
 */
export class DiagnosticsService {
  /** Version reported in the header of the report. */
  private readonly applicationVersion: string

  /** Commit reported in the header of the report. */
  private readonly applicationCommit: string

  /** Preprocessing mode reported when the job does not carry one. */
  private readonly preprocessingEnabled: boolean

  /** Layout mode reported when the job does not carry one. */
  private readonly layoutMode: LayoutMode

  /** Clock used to stamp the report. */
  private readonly now: () => Date

  /**
   * Create a diagnostics service.
   *
   * Args:
   *   options: Optional application-version, preprocessing-mode and clock
   *     overrides.
   */
  constructor(options: DiagnosticsServiceOptions = {}) {
    this.applicationVersion = options.applicationVersion ?? APP_VERSION
    this.applicationCommit = options.applicationCommit ?? APP_COMMIT
    this.preprocessingEnabled = options.preprocessingEnabled ?? true
    this.layoutMode = options.layoutMode ?? DEFAULT_LAYOUT_MODE
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Build the structured diagnostic report of a finished job.
   *
   * The preprocessing mode is taken from the job, so the report always
   * describes the mode the run actually used; a job that predates the recorded
   * setting falls back to the service-wide mode.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are described.
   *
   * Returns:
   *   A {@link DiagnosticsReport} with one entry per job document, in document
   *   order.
   */
  buildReport(
    job: Pick<ProcessingJob, 'documents' | 'results' | 'preprocessingEnabled' | 'layoutMode'>,
  ): DiagnosticsReport {
    const resultByDocumentId = new Map<string, ProcessingJobResult>()
    for (const result of job.results) {
      if (!resultByDocumentId.has(result.documentId)) {
        resultByDocumentId.set(result.documentId, result)
      }
    }

    const layoutMode = job.layoutMode ?? this.layoutMode
    const documents = job.documents.map((document) =>
      buildDocumentDiagnostics(document, resultByDocumentId.get(document.id), layoutMode),
    )

    return {
      applicationVersion: this.applicationVersion,
      applicationCommit: this.applicationCommit,
      processingDate: this.now().toISOString(),
      preprocessingEnabled: job.preprocessingEnabled ?? this.preprocessingEnabled,
      documents,
    }
  }

  /**
   * Render a structured report as human-readable text.
   *
   * Args:
   *   report: Report to render.
   *
   * Returns:
   *   The UTF-8 text of the report.
   */
  toText(report: DiagnosticsReport): string {
    return renderReport(report)
  }

  /**
   * Build and render the report of a finished job.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are described.
   *
   * Returns:
   *   The UTF-8 text of the report.
   */
  toTextFromJob(
    job: Pick<ProcessingJob, 'documents' | 'results' | 'preprocessingEnabled' | 'layoutMode'>,
  ): string {
    return renderReport(this.buildReport(job))
  }

  /**
   * Build and render the report of a finished job as a `Blob`.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are described.
   *
   * Returns:
   *   A {@link DIAGNOSTICS_MIME_TYPE} `Blob` ready to be downloaded.
   */
  toBlobFromJob(
    job: Pick<ProcessingJob, 'documents' | 'results' | 'preprocessingEnabled' | 'layoutMode'>,
  ): Blob {
    return new Blob([this.toTextFromJob(job)], { type: DIAGNOSTICS_MIME_TYPE })
  }
}
