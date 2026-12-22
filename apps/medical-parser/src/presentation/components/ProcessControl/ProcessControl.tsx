import type { Ref } from 'react'

import './ProcessControl.css'

/**
 * Identifier of the hint that describes why the start action may be disabled.
 *
 * The hint is referenced by the button through `aria-describedby`, so the
 * reason is announced together with the button's name.
 */
const HINT_ID = 'process-control-hint'

/**
 * Props of the {@link ProcessControl} component.
 *
 * The component is purely presentational: it never runs the OCR itself. A run
 * is requested through {@link ProcessControlProps.onStartProcessing}, and the
 * caller decides whether the batch can be started at all by supplying the
 * current document count and the processing flag.
 */
export interface ProcessControlProps {
  /**
   * Optional ref to the start button.
   *
   * The page uses it to move focus back to the start action after a run
   * settles, so keyboard users do not lose their place.
   */
  readonly startButtonRef?: Ref<HTMLButtonElement>

  /**
   * Number of accepted documents in the batch.
   *
   * The start action stays disabled while the value is `0`, so a batch that is
   * empty or contains only rejected files cannot be started.
   */
  readonly documentCount?: number

  /**
   * Whether a processing run is already in flight.
   *
   * While `true` the start action stays disabled, so a batch that is already
   * being processed cannot be started a second time.
   */
  readonly isProcessingStarted?: boolean

  /** Called when the user asks to start the recognition run. */
  readonly onStartProcessing?: () => void
}

/**
 * Presentational control that starts the recognition run.
 *
 * Renders a «Запустить распознавание» button whose visible label also serves
 * as its accessible name. The engine, preprocessing, layout-source and
 * diagnostics settings are not exposed: the medical application always
 * recognizes with its fixed configuration, and the layout source is fixed to
 * the native Tesseract segmentation. The button is disabled when the batch
 * holds no accepted documents and while a run is already in flight; it is
 * active only when there is something to process and no run is going on. The
 * double-start protection itself lives in the batch state, so a repeated
 * activation never launches a second run.
 *
 * Args:
 *   props: Document count, processing flag and start callback described by
 *     {@link ProcessControlProps}.
 *
 * Returns:
 *   The rendered process control.
 */
function ProcessControl({
  startButtonRef,
  documentCount = 0,
  isProcessingStarted = false,
  onStartProcessing,
}: ProcessControlProps) {
  const hasDocuments = documentCount > 0
  const isDisabled = !hasDocuments || isProcessingStarted
  const hint = describeHint(hasDocuments, isProcessingStarted)

  return (
    <section className="process-control" aria-label="Запуск распознавания">
      <button
        ref={startButtonRef}
        type="button"
        className="process-control__start"
        data-testid="batch-start-processing"
        onClick={onStartProcessing}
        aria-describedby={HINT_ID}
        aria-disabled={isDisabled}
        disabled={isDisabled}
      >
        Запустить распознавание
      </button>

      <p className="process-control__hint" id={HINT_ID}>
        {hint}
      </p>
    </section>
  )
}

/**
 * Build the hint shown below the start action.
 *
 * Args:
 *   hasDocuments: Whether the batch holds at least one accepted document.
 *   isProcessingStarted: Whether a run is currently in flight.
 *
 * Returns:
 *   A Russian sentence describing the current state of the control.
 */
function describeHint(hasDocuments: boolean, isProcessingStarted: boolean): string {
  if (isProcessingStarted) {
    return 'Идёт распознавание…'
  }

  if (hasDocuments) {
    return 'Документы готовы к распознаванию'
  }

  return 'Добавьте хотя бы один документ, чтобы запустить распознавание'
}

export default ProcessControl
