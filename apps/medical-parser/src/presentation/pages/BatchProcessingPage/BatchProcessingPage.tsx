import { useEffect, useRef } from 'react'

import type { BatchProcessingProgress } from '@/application/services/BatchProcessingService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'
import BatchUpload from '@/presentation/components/BatchUpload/BatchUpload.tsx'
import ExportPanel, {
  type ExportPanelProps,
} from '@/presentation/components/ExportPanel/ExportPanel.tsx'
import ProcessControl from '@/presentation/components/ProcessControl/ProcessControl.tsx'
import ProcessingErrorBanner from '@/presentation/components/ProcessingErrorBanner/ProcessingErrorBanner.tsx'
import ProcessingStatus from '@/presentation/components/ProcessingStatus/ProcessingStatus.tsx'
import type { RejectedFile } from '@/shared/types/upload.ts'

import './BatchProcessingPage.css'

/** Identifier of the hint that explains why the clear action may be disabled. */
const CLEAR_HINT_ID = 'batch-processing-clear-hint'

/**
 * Actions the page triggers on the batch state controller.
 *
 * The page declares the operations it uses structurally (instead of importing
 * the state controller type from the app layer), so the presentation layer
 * stays independent of `@/app/` and the app-level session only has to satisfy
 * this narrow view.
 */
export interface BatchProcessingPageActions {
  /** Accept a new selection of files and append it to the current batch. */
  readonly addFiles: (files: readonly File[]) => void

  /** Remove a single accepted document by its identifier. */
  readonly removeDocument: (documentId: string) => void

  /** Remove a single rejected file entry. */
  readonly removeRejected: (rejectedFile: RejectedFile) => void

  /** Drop the whole batch, releasing both accepted documents and rejections. */
  readonly clearBatch: () => void

  /** Process the current batch through OCR and structural analysis. */
  readonly startProcessing: () => void

  /** Cancel the processing run that is currently in flight. */
  readonly cancelProcessing: () => void
}

/**
 * View of the batch state controller the page renders.
 *
 * The view is structural: the app-level controller returned by the state hook
 * satisfies it, and the presentation layer never imports the controller type
 * from `@/app/`.
 */
export interface BatchProcessingPageController extends BatchProcessingPageActions {
  /** Documents accepted into the current batch, in selection order. */
  readonly documents: readonly Document[]

  /** Files rejected while accepting the current batch, with their reasons. */
  readonly rejected: readonly RejectedFile[]

  /** Finished processing job of the current batch, or `null`. */
  readonly job: ProcessingJob | null

  /** Whole-batch failure reason, or `null`. */
  readonly processingError: string | null

  /** Whether a processing run is currently in flight. */
  readonly isProcessingStarted: boolean

  /** Progress of the current processing run, or `null` before one started. */
  readonly processingProgress: BatchProcessingProgress | null
}

/** Props of the {@link BatchProcessingPage} component. */
export interface BatchProcessingPageProps {
  /**
   * Ready state controller of the current batch.
   *
   * Built by the app-level session (which owns the service graph), so the page
   * never calls the state hook or builds a concrete service itself. Typed as a
   * structural view so the presentation layer does not import `@/app/`.
   */
  readonly controller: BatchProcessingPageController

  /** Excel export operations injected into the export panel. */
  readonly exportService: ExportPanelProps['exportService']
}

/**
 * Main screen for the image upload stage.
 *
 * The page hosts the {@link BatchUpload} control, keeps the assembled batch in
 * memory through {@link BatchProcessingPageController}, shows a summary of the accepted and
 * rejected files, renders the processing progress published by
 * {@link BatchProcessingPageController} through {@link ProcessingStatus}, lets the user start
 * the recognition run through {@link ProcessControl}, cancel a run that is in
 * flight through a dedicated action and clear the batch. Cancelling stops the
 * run and unfreezes the batch again. Once a processing run has produced
 * results, the {@link ExportPanel} offers to download them as a single Excel
 * file. The recognition settings are fixed by the application, so no engine,
 * preprocessing or diagnostics control is offered. A whole-batch failure is
 * reported by {@link ProcessingErrorBanner}, which also offers to run the batch
 * again; individual document failures are instead summarized by the processing
 * status.
 *
 * Args:
 *   props: Ready state controller and the export operations.
 *
 * Returns:
 *   The rendered batch processing page.
 */
function BatchProcessingPage({ controller, exportService }: BatchProcessingPageProps) {
  const {
    documents,
    rejected,
    job,
    processingError,
    isProcessingStarted,
    processingProgress,
    addFiles,
    startProcessing,
    removeDocument,
    removeRejected,
    clearBatch,
    cancelProcessing,
  } = controller

  const statusRef = useRef<HTMLElement>(null)
  const startButtonRef = useRef<HTMLButtonElement>(null)
  const errorMessageRef = useRef<HTMLParagraphElement>(null)
  const retryButtonRef = useRef<HTMLButtonElement>(null)
  const downloadButtonRef = useRef<HTMLButtonElement>(null)
  const wasProcessingRef = useRef(false)

  const totalCount = documents.length + rejected.length
  const isExportReady = job !== null && job.results.length > 0

  /*
   * Keep focus in a meaningful place across the lifecycle of a run without
   * chasing the frequent progress updates in between. When a run starts the
   * start action becomes disabled and the browser would drop focus, so it is
   * moved onto the progress section. Once the run settles focus is moved onto
   * the element that matters next: the retry action after a failure, the
   * download action when results are ready, or the start action otherwise.
   */
  useEffect(() => {
    const wasProcessing = wasProcessingRef.current
    wasProcessingRef.current = isProcessingStarted

    if (isProcessingStarted && !wasProcessing) {
      statusRef.current?.focus()
      return
    }

    if (!isProcessingStarted && wasProcessing) {
      if (processingError !== null) {
        const errorTarget = retryButtonRef.current ?? errorMessageRef.current
        errorTarget?.focus()
        return
      }

      if (isExportReady) {
        downloadButtonRef.current?.focus()
        return
      }

      startButtonRef.current?.focus()
    }
  }, [isProcessingStarted, processingError, isExportReady])

  return (
    <main
      className="batch-processing-page"
      data-testid="batch-processing-page"
      data-app-version={APP_VERSION}
      data-app-commit={APP_COMMIT}
    >
      <h1 className="batch-processing-page__title">Пакетная обработка выписок</h1>

      <BatchUpload
        documents={documents}
        rejected={rejected}
        onFilesSelected={addFiles}
        onRemoveDocument={removeDocument}
        onRemoveRejected={removeRejected}
        isProcessingStarted={isProcessingStarted}
      />

      {/*
        The batch summary is plain text: the upload control already exposes a
        polite live region for the accepted/rejected counts, so marking this
        summary as another live region would announce every change twice.
      */}
      <p className="batch-processing-page__summary">
        {formatSummary(documents.length, rejected.length)}
      </p>

      <ProcessControl
        startButtonRef={startButtonRef}
        documentCount={documents.length}
        isProcessingStarted={isProcessingStarted}
        onStartProcessing={startProcessing}
      />

      <ProcessingErrorBanner
        messageRef={errorMessageRef}
        retryButtonRef={retryButtonRef}
        message={processingError}
        onRetry={startProcessing}
        isRetryDisabled={isProcessingStarted || documents.length === 0}
      />

      <ProcessingStatus
        ref={statusRef}
        isProcessing={isProcessingStarted}
        progress={processingProgress}
        documents={documents}
      />

      <ExportPanel downloadButtonRef={downloadButtonRef} job={job} exportService={exportService} />

      {isProcessingStarted && (
        <button type="button" className="batch-processing-page__cancel" onClick={cancelProcessing}>
          Отменить
        </button>
      )}

      <button
        type="button"
        className="batch-processing-page__clear"
        onClick={clearBatch}
        aria-describedby={CLEAR_HINT_ID}
        aria-disabled={isProcessingStarted || totalCount === 0}
        disabled={isProcessingStarted || totalCount === 0}
      >
        Очистить пачку
      </button>
      <span className="batch-processing-page__visually-hidden" id={CLEAR_HINT_ID}>
        {describeClearHint(isProcessingStarted, totalCount)}
      </span>
    </main>
  )
}

/**
 * Build the hint that explains the state of the clear action.
 *
 * Args:
 *   isProcessingStarted: Whether a run is currently in flight.
 *   totalCount: Number of accepted and rejected files in the batch.
 *
 * Returns:
 *   A Russian sentence describing why the clear action is available or not.
 */
function describeClearHint(isProcessingStarted: boolean, totalCount: number): string {
  if (isProcessingStarted) {
    return 'Недоступно во время распознавания'
  }

  if (totalCount === 0) {
    return 'Пачка пуста'
  }

  return 'Удаляет все документы и отклонённые файлы'
}

/**
 * Build the batch summary line.
 *
 * Args:
 *   documentCount: Number of accepted documents.
 *   rejectedCount: Number of rejected files.
 *
 * Returns:
 *   A Russian sentence with the correct plural forms, for example
 *   `3 документа готовы к обработке, 1 отклонено`.
 */
function formatSummary(documentCount: number, rejectedCount: number): string {
  const documentWord = pluralize(documentCount, 'документ', 'документа', 'документов')
  const readiness = pluralize(documentCount, 'готов', 'готовы', 'готово')

  return `${documentCount} ${documentWord} ${readiness} к обработке, ${rejectedCount} отклонено`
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

export default BatchProcessingPage
