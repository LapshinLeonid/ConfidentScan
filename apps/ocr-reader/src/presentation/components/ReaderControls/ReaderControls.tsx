import type { Ref } from 'react'

import {
  listOCREngines,
  type OCREngineDescriptor,
  type OCREngineId,
  type OCREngineStatus,
} from '@confidentscan/ocr-core'

import { DEFAULT_READER_ENGINE_ID } from '../../../shared/config/readerDefaults.ts'

import './ReaderControls.css'

/**
 * Identifier of the hint that describes why the start action may be disabled.
 *
 * The hint is referenced by the button through `aria-describedby`, so the
 * reason is announced together with the button's name.
 */
const HINT_ID = 'reader-controls-hint'

/** Identifier of the engine selector, referenced by its label. */
const ENGINE_SELECT_ID = 'reader-controls-engine'

/** Identifier of the engine status text, referenced by the selector. */
const ENGINE_STATUS_ID = 'reader-controls-engine-status'

/** Identifier of the selected engine description, referenced by the selector. */
const ENGINE_DESCRIPTION_ID = 'reader-controls-engine-description'

/**
 * Props of the {@link ReaderControls} component.
 *
 * The component is purely presentational: it never runs the recognition itself.
 * A run is requested through {@link ReaderControlsProps.onStart}, and the caller
 * decides whether the batch can be started at all by supplying the current file
 * count and the running flag.
 */
export interface ReaderControlsProps {
  /**
   * Optional ref to the start button.
   *
   * The page uses it to move focus back to the start action after a run
   * settles, so keyboard users do not lose their place.
   */
  readonly startButtonRef?: Ref<HTMLButtonElement>

  /** Number of accepted images in the batch. */
  readonly fileCount?: number

  /** Whether a recognition run is already in flight. */
  readonly isRunning?: boolean

  /** Called when the user asks to start the recognition run. */
  readonly onStart?: () => void

  /** Called when the user asks to cancel the run that is in flight. */
  readonly onCancel?: () => void

  /**
   * OCR engines offered by the selector.
   *
   * Defaults to {@link listOCREngines}, so the component renders every
   * registered engine without knowing any of them. A caller can supply a
   * different list, which is what tests use to exercise several engines.
   */
  readonly engines?: readonly OCREngineDescriptor[]

  /** Identifier of the currently selected engine. */
  readonly selectedEngineId?: OCREngineId

  /** Called when the user selects another engine. */
  readonly onEngineChange?: (engineId: OCREngineId) => void

  /** Lifecycle state of the selected engine. */
  readonly engineStatus?: OCREngineStatus

  /** Human-readable reason the selected engine could not be initialized. */
  readonly engineError?: string | null

  /** Whether image preprocessing before OCR is currently enabled. */
  readonly preprocessingEnabled?: boolean

  /** Called when the user toggles image preprocessing before OCR. */
  readonly onPreprocessingChange?: (enabled: boolean) => void
}

/**
 * Presentational control that starts and cancels the recognition run.
 *
 * Renders the primary «Распознать текст» action whose visible label also serves
 * as its accessible name and keeps the secondary run controls — the engine
 * selector, the selected engine description and the preprocessing checkbox —
 * inside a collapsed-by-default «Расширенные настройки» disclosure. The default
 * scenario therefore needs no engine or preprocessing choice at all. The engine
 * status text stays outside the disclosure so initialization progress and
 * failures remain visible even when the settings are collapsed. The start
 * action is disabled when the batch holds no accepted images and while a run is
 * already in flight; the engine selector and the preprocessing checkbox are
 * frozen during a run so the batch cannot change mid-run. While a run is in
 * flight a «Отменить» action is offered instead of a second start. The
 * double-start protection itself lives in the batch state, so a repeated
 * activation never launches a second run.
 *
 * Args:
 *   props: File count, running flag, engine selection and callbacks described by
 *     {@link ReaderControlsProps}.
 *
 * Returns:
 *   The rendered controls.
 */
function ReaderControls({
  startButtonRef,
  fileCount = 0,
  isRunning = false,
  onStart,
  onCancel,
  engines = listOCREngines(),
  selectedEngineId = DEFAULT_READER_ENGINE_ID,
  onEngineChange,
  engineStatus = 'idle',
  engineError = null,
  preprocessingEnabled = true,
  onPreprocessingChange,
}: ReaderControlsProps) {
  const hasFiles = fileCount > 0
  const isStartDisabled = !hasFiles || isRunning
  const selectedEngine = engines.find((engine) => engine.id === selectedEngineId)

  return (
    <section className="reader-controls" aria-label="Запуск распознавания">
      <div className="reader-controls__actions">
        <button
          ref={startButtonRef}
          type="button"
          className="reader-controls__start"
          data-testid="reader-start"
          onClick={onStart}
          aria-describedby={HINT_ID}
          aria-disabled={isStartDisabled}
          disabled={isStartDisabled}
        >
          Распознать текст
        </button>

        {isRunning && (
          <button
            type="button"
            className="reader-controls__cancel"
            data-testid="reader-cancel"
            onClick={onCancel}
          >
            Отменить
          </button>
        )}
      </div>

      <p className="reader-controls__hint" id={HINT_ID}>
        {describeHint(hasFiles, isRunning)}
      </p>

      <p
        className="reader-controls__engine-status"
        id={ENGINE_STATUS_ID}
        data-testid="reader-engine-status"
        data-status={engineStatus}
        role="status"
        aria-live="polite"
      >
        {describeEngineStatus(engineStatus, engineError)}
      </p>

      <details className="reader-controls__advanced" data-testid="reader-advanced-settings">
        <summary className="reader-controls__advanced-summary">Расширенные настройки</summary>

        <div className="reader-controls__advanced-body">
          <div className="reader-controls__engine">
            <label className="reader-controls__engine-label" htmlFor={ENGINE_SELECT_ID}>
              Движок распознавания
            </label>
            <select
              id={ENGINE_SELECT_ID}
              className="reader-controls__engine-select"
              data-testid="reader-engine-select"
              value={selectedEngineId}
              disabled={isRunning}
              aria-describedby={`${ENGINE_DESCRIPTION_ID} ${ENGINE_STATUS_ID}`}
              onChange={(event) => onEngineChange?.(event.target.value)}
            >
              {engines.map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.label}
                </option>
              ))}
            </select>
            <p className="reader-controls__engine-description" id={ENGINE_DESCRIPTION_ID}>
              {selectedEngine?.description ?? ''}
            </p>
          </div>

          <div className="reader-controls__options">
            <label className="reader-controls__option">
              <input
                type="checkbox"
                className="reader-controls__option-input"
                data-testid="reader-preprocessing-toggle"
                checked={preprocessingEnabled}
                disabled={isRunning}
                onChange={(event) => onPreprocessingChange?.(event.target.checked)}
              />
              Использовать предобработку изображений
            </label>
          </div>
        </div>
      </details>
    </section>
  )
}

/**
 * Build the hint shown below the start action.
 *
 * Args:
 *   hasFiles: Whether the batch holds at least one accepted image.
 *   isRunning: Whether a run is currently in flight.
 *
 * Returns:
 *   A Russian sentence describing the current state of the control.
 */
function describeHint(hasFiles: boolean, isRunning: boolean): string {
  if (isRunning) {
    return 'Идёт распознавание…'
  }

  if (hasFiles) {
    return 'Изображения готовы к распознаванию'
  }

  return 'Добавьте хотя бы одно изображение, чтобы запустить распознавание'
}

/**
 * Build the status text of the selected OCR engine.
 *
 * Args:
 *   status: Lifecycle state of the selected engine.
 *   error: Reason reported when the engine could not be initialized.
 *
 * Returns:
 *   A Russian sentence describing the engine state, or the failure reason when
 *   initialization failed.
 */
function describeEngineStatus(status: OCREngineStatus, error: string | null): string {
  switch (status) {
    case 'initializing':
      return 'Идёт инициализация движка…'
    case 'ready':
      return 'Движок готов к работе'
    case 'error':
      return error
        ? `Не удалось инициализировать движок: ${error}`
        : 'Не удалось инициализировать движок'
    case 'idle':
      return 'Движок загрузится при запуске распознавания'
  }
}

export default ReaderControls
