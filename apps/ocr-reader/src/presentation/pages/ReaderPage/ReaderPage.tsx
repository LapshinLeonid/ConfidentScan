import { useEffect, useRef } from 'react'

import { isReaderBatchRunning } from '../../../application/types/ReaderRun.ts'
import type { ReaderResultExporter } from '../../../application/ports/ReaderResultExporter.ts'
import type { ReaderViewController } from '../../../application/types/ReaderViewController.ts'
import {
  createBrowserReaderClipboard,
  type ReaderClipboard,
} from '../../clipboard/readerClipboard.ts'
import { APP_COMMIT, APP_VERSION } from '../../../shared/config/app.ts'
import ReaderControls from '../../components/ReaderControls/ReaderControls.tsx'
import ReaderErrorBanner from '../../components/ReaderErrorBanner/ReaderErrorBanner.tsx'
import ReaderProgress from '../../components/ReaderProgress/ReaderProgress.tsx'
import ReaderResult from '../../components/ReaderResult/ReaderResult.tsx'
import ReaderUpload from '../../components/ReaderUpload/ReaderUpload.tsx'

import './ReaderPage.css'

/** Identifier of the hint that explains why the clear action may be disabled. */
const CLEAR_HINT_ID = 'reader-page-clear-hint'

/** Props of the {@link ReaderPage} component. */
export interface ReaderPageProps {
  /**
   * Ready state controller of the current session.
   *
   * Built by the app-level session (which owns the service graph), so the page
   * never calls the state hook or builds a concrete service itself.
   */
  readonly controller: ReaderViewController

  /**
   * Clipboard port used by the «copy all» action.
   *
   * Defaults to the browser-backed adapter, so the production page never
   * depends on a test override. Tests may inject a fake to drive the success and
   * failure paths deterministically.
   */
  readonly clipboard?: ReaderClipboard

  /**
   * Exporter that builds the `.xlsx` workbook of the whole batch.
   *
   * Injected by the app-level composition root (which owns the infrastructure
   * wiring), so the page never imports the spreadsheet library or the
   * infrastructure layer itself.
   */
  readonly exportService: ReaderResultExporter
}

/**
 * Main screen of the OCR Reader.
 *
 * The page hosts the {@link ReaderUpload} control, shows the accepted and
 * rejected files, lets the user pick the engine and toggle preprocessing
 * through {@link ReaderControls}, renders the run progress through
 * {@link ReaderProgress}, reports a whole-batch failure through
 * {@link ReaderErrorBanner} and shows the aggregated text through
 * {@link ReaderResult}. Cancelling stops a run in flight and unfreezes the
 * batch, and a run can be started again afterwards. The page never builds a
 * worker or a service itself: every operation is delegated to the injected
 * {@link ReaderPageProps.controller}.
 *
 * Args:
 *   props: Ready state controller and the optional clipboard port.
 *
 * Returns:
 *   The rendered reader page.
 */
function ReaderPage({
  controller,
  clipboard = createBrowserReaderClipboard(),
  exportService,
}: ReaderPageProps) {
  const {
    files,
    rejected,
    engineId,
    engineStatus,
    engineError,
    preprocessingEnabled,
    batch,
    result,
    batchError,
    addFiles,
    removeFile,
    removeRejected,
    clear,
    setEngine,
    setPreprocessing,
    start,
    cancel,
    retry,
  } = controller

  const statusRef = useRef<HTMLElement>(null)
  const startButtonRef = useRef<HTMLButtonElement>(null)
  const errorMessageRef = useRef<HTMLParagraphElement>(null)
  const retryButtonRef = useRef<HTMLButtonElement>(null)
  const wasRunningRef = useRef(false)

  const isRunning = isReaderBatchRunning(batch.status)
  const totalCount = files.length + rejected.length

  /*
   * Keep focus in a meaningful place across the lifecycle of a run without
   * chasing the frequent progress updates in between. When a run starts the
   * start action becomes disabled and the browser would drop focus, so it is
   * moved onto the progress section. Once the run settles focus is moved onto
   * the retry action after a failure, or back to the start action otherwise.
   */
  useEffect(() => {
    const wasRunning = wasRunningRef.current
    wasRunningRef.current = isRunning

    if (isRunning && !wasRunning) {
      statusRef.current?.focus()
      return
    }

    if (!isRunning && wasRunning) {
      if (batchError !== null) {
        const errorTarget = retryButtonRef.current ?? errorMessageRef.current
        errorTarget?.focus()
        return
      }

      startButtonRef.current?.focus()
    }
  }, [isRunning, batchError])

  return (
    <main
      className="reader-page"
      data-testid="reader-app"
      data-app-version={APP_VERSION}
      data-app-commit={APP_COMMIT}
    >
      <ReaderUpload
        files={files}
        rejected={rejected}
        onFilesSelected={addFiles}
        onRemoveFile={removeFile}
        onRemoveRejected={removeRejected}
        isRunning={isRunning}
      />

      <p className="reader-page__summary">{formatSummary(files.length, rejected.length)}</p>

      <ReaderControls
        startButtonRef={startButtonRef}
        fileCount={files.length}
        isRunning={isRunning}
        onStart={start}
        onCancel={cancel}
        selectedEngineId={engineId}
        onEngineChange={setEngine}
        engineStatus={engineStatus}
        engineError={engineError}
        preprocessingEnabled={preprocessingEnabled}
        onPreprocessingChange={setPreprocessing}
      />

      <ReaderErrorBanner
        messageRef={errorMessageRef}
        retryButtonRef={retryButtonRef}
        message={batchError}
        onRetry={retry}
        isRetryDisabled={isRunning || files.length === 0}
      />

      <ReaderProgress
        ref={statusRef}
        isRunning={isRunning}
        progress={batch}
        files={files}
        result={result}
      />

      <ReaderResult
        result={result}
        files={files}
        isRunning={isRunning}
        clipboard={clipboard}
        exportService={exportService}
      />

      <button
        type="button"
        className="reader-page__clear"
        data-testid="reader-clear"
        onClick={clear}
        aria-describedby={CLEAR_HINT_ID}
        aria-disabled={isRunning || totalCount === 0}
        disabled={isRunning || totalCount === 0}
      >
        Очистить пачку
      </button>
      <span className="reader-page__visually-hidden" id={CLEAR_HINT_ID}>
        {describeClearHint(isRunning, totalCount)}
      </span>
    </main>
  )
}

/**
 * Build the hint that explains the state of the clear action.
 *
 * Args:
 *   isRunning: Whether a run is currently in flight.
 *   totalCount: Number of accepted and rejected files in the batch.
 *
 * Returns:
 *   A Russian sentence describing why the clear action is available or not.
 */
function describeClearHint(isRunning: boolean, totalCount: number): string {
  if (isRunning) {
    return 'Недоступно во время распознавания'
  }

  if (totalCount === 0) {
    return 'Пачка пуста'
  }

  return 'Удаляет все изображения и отклонённые файлы'
}

/**
 * Build the batch summary line.
 *
 * Args:
 *   fileCount: Number of accepted images.
 *   rejectedCount: Number of rejected files.
 *
 * Returns:
 *   A Russian sentence with the correct plural forms, for example
 *   `3 файла готовы к обработке, 1 отклонено`.
 */
function formatSummary(fileCount: number, rejectedCount: number): string {
  const fileWord = pluralizeFile(fileCount)
  const readiness = pluralize(fileCount, 'готов', 'готовы', 'готово')

  return `${fileCount} ${fileWord} ${readiness} к обработке, ${rejectedCount} отклонено`
}

/** Pick the Russian plural form of the word "файл" for a count. */
function pluralizeFile(count: number): string {
  return pluralize(count, 'файл', 'файла', 'файлов')
}

/**
 * Pick the Russian plural form of a word for a count.
 *
 * Args:
 *   count: Non-negative count the form is chosen for.
 *   one: Form used with 1, 21, 31, ... .
 *   few: Form used with 2-4, 22-24, ... .
 *   many: Form used with 0, 5-20, 25-30, ... .
 *
 * Returns:
 *   One of the provided forms.
 */
function pluralize(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10
  const mod100 = count % 100

  if (mod10 === 1 && mod100 !== 11) {
    return one
  }

  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return few
  }

  return many
}

export default ReaderPage
