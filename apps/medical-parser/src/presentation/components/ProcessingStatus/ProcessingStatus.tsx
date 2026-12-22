import type { Ref } from 'react'

import type {
  BatchProcessingPhase,
  BatchProcessingProgress,
} from '@/application/services/BatchProcessingService.ts'
import type { Document } from '@/domain/document/Document.ts'

import './ProcessingStatus.css'

/**
 * Phase shown before any processing run has started.
 *
 * The batch processing service only ever reports the phases of a run in
 * flight, so the presentation layer adds the `idle` phase for the state the
 * page shows before the first run.
 */
export type ProcessingStatusPhase = 'idle' | BatchProcessingPhase

/** Document being processed, in the shape shown to the user. */
export interface ProcessingStatusDocument {
  /** Stable identifier of the document. */
  readonly id: string

  /** File name of the document's image, suitable for display. */
  readonly name: string
}

/**
 * Props of the {@link ProcessingStatus} component.
 *
 * The component is purely presentational: it renders the progress it is given
 * and never runs the OCR itself. The progress is the raw event published by the
 * batch processing service, so there is a single source of truth, and the
 * documents are only used to resolve the file name of the current document.
 */
export interface ProcessingStatusProps {
  /**
   * Optional ref to the rendered section.
   *
   * The section is the region the page moves focus to when a run starts, so
   * the progress is announced without the focus being lost when the start
   * action becomes disabled.
   */
  readonly ref?: Ref<HTMLElement>

  /**
   * Whether a processing run is currently in flight.
   *
   * The page knows this as soon as the run is requested, before the service has
   * published its first progress event, so the busy state is driven by this
   * flag when it is provided. When it is omitted the component falls back to
   * the phase of {@link ProcessingStatusProps.progress}.
   */
  readonly isProcessing?: boolean

  /**
   * Progress of the current processing run, or `null` before one has started.
   *
   * A `null` value renders the `idle` phase at `0%`.
   */
  readonly progress?: BatchProcessingProgress | null

  /** Documents of the batch, used to resolve the current document's name. */
  readonly documents?: readonly Document[]
}

/** Documents used when the caller provides no batch. */
const NO_DOCUMENTS: readonly Document[] = []

/**
 * Progress of a batch processing run.
 *
 * Renders the overall progress of the batch as an accessible progress bar, the
 * document being processed right now and the counts of successful and failed
 * documents. The textual description is exposed through a polite live region so
 * screen readers announce changes without interrupting the user, while the
 * progress bar itself carries the standard `role="progressbar"` and
 * `aria-valuenow`/`aria-valuemin`/`aria-valuemax` attributes.
 *
 * While a run is in flight the section is marked with `aria-busy`, so assistive
 * technologies can treat the region as being updated and hold back the repeated
 * per-document announcements; the flag is dropped again on completion, failure
 * and cancellation. The busy state is taken from {@link ProcessingStatusProps.isProcessing}
 * when the caller provides it, and otherwise derived from the phase of the
 * current progress. The section is also a programmatic focus target
 * (`tabIndex={-1}`) so the page can keep focus in a meaningful place after the
 * start action becomes disabled.
 *
 * Args:
 *   props: Progress values described by {@link ProcessingStatusProps}.
 *
 * Returns:
 *   The rendered progress section.
 */
function ProcessingStatus({
  ref,
  isProcessing,
  progress = null,
  documents = NO_DOCUMENTS,
}: ProcessingStatusProps) {
  const phase: ProcessingStatusPhase = progress?.phase ?? 'idle'
  const isBusy = isProcessing ?? (phase === 'recognizing' || phase === 'extracting')
  const percent = Math.round(clampFraction(progress?.progress ?? 0) * 100)
  const completedCount = progress?.completedCount ?? 0
  const totalCount = progress?.totalCount ?? 0
  const succeededCount = progress?.succeededCount ?? 0
  const failedCount = progress?.failedCount ?? 0
  const currentDocument = resolveCurrentDocument(progress?.currentDocumentId ?? null, documents)
  const statusText = describeStatus(phase, completedCount, totalCount)

  return (
    <section
      ref={ref}
      className="processing-status"
      aria-label="Прогресс распознавания"
      aria-busy={isBusy}
      tabIndex={-1}
    >
      <h2 className="processing-status__title">Прогресс распознавания</h2>

      <div className="processing-status__overall">
        <div
          className="processing-status__bar"
          role="progressbar"
          data-testid="processing-progress"
          aria-label="Общий прогресс пакета"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={statusText}
          data-phase={phase}
          data-completed-count={completedCount}
          data-total-count={totalCount}
          data-succeeded-count={succeededCount}
          data-failed-count={failedCount}
        >
          <div
            className="processing-status__bar-fill"
            data-phase={phase}
            style={{ width: `${percent}%` }}
          />
        </div>
        <span className="processing-status__percent">{percent}%</span>
      </div>

      <p className="processing-status__status" role="status" aria-live="polite">
        {statusText}
      </p>

      <p className="processing-status__counts">
        <span className="processing-status__count processing-status__count--succeeded">
          Успешно: {succeededCount}
        </span>
        <span className="processing-status__count processing-status__count--failed">
          С ошибками: {failedCount}
        </span>
      </p>

      <p className="processing-status__document">
        <span className="processing-status__document-label">Текущий документ: </span>
        <span
          className="processing-status__document-name"
          title={currentDocument?.name}
          data-empty={currentDocument === null}
        >
          {currentDocument?.name ?? '—'}
        </span>
      </p>
    </section>
  )
}

/**
 * Build the textual description of the current phase.
 *
 * Args:
 *   phase: Phase of the batch run.
 *   completedCount: Number of processed documents.
 *   totalCount: Total number of documents.
 *
 * Returns:
 *   A Russian sentence describing the phase, suitable for the live region and
 *   for the `aria-valuetext` of the progress bar.
 */
function describeStatus(
  phase: ProcessingStatusPhase,
  completedCount: number,
  totalCount: number,
): string {
  switch (phase) {
    case 'idle':
      return 'Распознавание не запущено'
    case 'recognizing':
      return `Распознавание: обработано ${completedCount} из ${totalCount}`
    case 'extracting':
      return `Извлечение полей: обработано ${completedCount} из ${totalCount}`
    case 'completed':
      return `Распознавание завершено: обработано ${completedCount} из ${totalCount}`
    case 'failed':
      return 'Распознавание прервано из-за ошибки'
  }
}

/**
 * Resolve the document being processed into its display shape.
 *
 * Args:
 *   id: Identifier reported by the service, or `null`.
 *   documents: Documents of the batch.
 *
 * Returns:
 *   The current document, or `null` when no document is being processed. When
 *   the identifier cannot be matched, the identifier itself is used as the name
 *   so the interface still shows that a document is in progress.
 */
function resolveCurrentDocument(
  id: string | null,
  documents: readonly Document[],
): ProcessingStatusDocument | null {
  if (id === null) {
    return null
  }

  const document = documents.find((candidate) => candidate.id === id)
  return { id, name: document?.image.name ?? id }
}

/** Clamp a fraction to the closed range from 0 to 1. */
function clampFraction(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }

  return Math.min(1, Math.max(0, value))
}

export default ProcessingStatus
