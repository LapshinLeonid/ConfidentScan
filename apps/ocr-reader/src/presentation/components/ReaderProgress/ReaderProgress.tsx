import type { Ref } from 'react'

import type { ReaderAcceptedImage } from '../../../application/types/ReaderBatch.ts'
import type { ReaderRunResult } from '../../../application/types/ReaderResult.ts'
import type { ReaderBatchProgress } from '../../../application/types/ReaderRun.ts'

import './ReaderProgress.css'

/**
 * Props of the {@link ReaderProgress} component.
 *
 * The component is purely presentational: it renders the progress it is given
 * and never runs the recognition itself. The progress is the raw event
 * published by the reader controller, so there is a single source of truth, and
 * the accepted images are only used to resolve the file name of the image being
 * recognized.
 */
export interface ReaderProgressProps {
  /**
   * Optional ref to the rendered section.
   *
   * The section is the region the page moves focus to when a run starts, so the
   * progress is announced without the focus being lost when the start action
   * becomes disabled.
   */
  readonly ref?: Ref<HTMLElement>

  /** Whether a recognition run is currently in flight. */
  readonly isRunning?: boolean

  /** Progress of the current run. */
  readonly progress: ReaderBatchProgress

  /** Accepted images of the batch, used to resolve the current file's name. */
  readonly files?: readonly ReaderAcceptedImage[]

  /** Aggregated result of the last run, used for the success/failure counts. */
  readonly result?: ReaderRunResult | null
}

/** Images used when the caller provides no batch. */
const NO_FILES: readonly ReaderAcceptedImage[] = []

/**
 * Progress of a recognition run.
 *
 * Renders the overall progress of the batch as an accessible progress bar, the
 * image being recognized right now and the counts of successful and failed
 * files. The textual description is exposed through a polite live region so
 * screen readers announce changes without interrupting the user, while the
 * progress bar itself carries the standard `role="progressbar"` and
 * `aria-valuenow`/`aria-valuemin`/`aria-valuemax` attributes. While a run is in
 * flight the section is marked with `aria-busy`, so assistive technologies can
 * hold back the repeated per-file announcements.
 *
 * Args:
 *   props: Progress values described by {@link ReaderProgressProps}.
 *
 * Returns:
 *   The rendered progress section.
 */
function ReaderProgress({
  ref,
  isRunning = false,
  progress,
  files = NO_FILES,
  result = null,
}: ReaderProgressProps) {
  const percent = Math.round(clampFraction(progress.progress) * 100)
  const isBusy =
    isRunning || progress.status === 'initializing' || progress.status === 'recognizing'
  const currentName = resolveCurrentFileName(progress.currentTaskId, files)
  const succeededCount = result?.files.filter((file) => file.status === 'recognized').length ?? 0
  const failedCount = result?.files.filter((file) => file.status === 'failed').length ?? 0
  const statusText = describeStatus(progress.status, progress.completedCount, progress.totalCount)

  return (
    <section
      ref={ref}
      className="reader-progress"
      aria-label="Прогресс распознавания"
      aria-busy={isBusy}
      tabIndex={-1}
    >
      <h2 className="reader-progress__title">Прогресс распознавания</h2>

      <div className="reader-progress__overall">
        <div
          className="reader-progress__bar"
          role="progressbar"
          data-testid="reader-progress"
          aria-label="Общий прогресс пачки"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={statusText}
          data-phase={progress.status}
          data-completed-count={progress.completedCount}
          data-total-count={progress.totalCount}
        >
          <div
            className="reader-progress__bar-fill"
            data-phase={progress.status}
            style={{ width: `${percent}%` }}
          />
        </div>
        <span className="reader-progress__percent">{percent}%</span>
      </div>

      <p className="reader-progress__status" role="status" aria-live="polite">
        {statusText}
      </p>

      {result !== null && (
        <p className="reader-progress__counts">
          <span className="reader-progress__count reader-progress__count--succeeded">
            Распознано: {succeededCount}
          </span>
          <span className="reader-progress__count reader-progress__count--failed">
            С ошибками: {failedCount}
          </span>
        </p>
      )}

      <p className="reader-progress__file">
        <span className="reader-progress__file-label">Текущий файл: </span>
        <span
          className="reader-progress__file-name"
          title={currentName ?? undefined}
          data-empty={currentName === null}
        >
          {currentName ?? '—'}
        </span>
      </p>
    </section>
  )
}

/**
 * Build the textual description of the current phase.
 *
 * Args:
 *   status: Phase of the run.
 *   completedCount: Number of processed files.
 *   totalCount: Total number of files.
 *
 * Returns:
 *   A Russian sentence describing the phase, suitable for the live region and
 *   for the `aria-valuetext` of the progress bar.
 */
function describeStatus(
  status: ReaderBatchProgress['status'],
  completedCount: number,
  totalCount: number,
): string {
  switch (status) {
    case 'idle':
      return 'Распознавание не запущено'
    case 'initializing':
      return 'Идёт инициализация движка…'
    case 'recognizing':
      return `Распознавание: обработано ${completedCount} из ${totalCount}`
    case 'completed':
      return `Распознавание завершено: обработано ${completedCount} из ${totalCount}`
    case 'failed':
      return 'Распознавание прервано из-за ошибки'
  }
}

/**
 * Resolve the image being recognized into its display name.
 *
 * Args:
 *   id: Identifier reported by the controller, or `null`.
 *   files: Accepted images of the batch.
 *
 * Returns:
 *   The file name, or `null` when no image is being recognized. When the
 *   identifier cannot be matched, the identifier itself is used so the
 *   interface still shows that a file is in progress.
 */
function resolveCurrentFileName(
  id: string | null,
  files: readonly ReaderAcceptedImage[],
): string | null {
  if (id === null) {
    return null
  }

  return files.find((file) => file.id === id)?.name ?? id
}

/** Clamp a fraction to the closed range from 0 to 1. */
function clampFraction(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }

  return Math.min(1, Math.max(0, value))
}

export default ReaderProgress
