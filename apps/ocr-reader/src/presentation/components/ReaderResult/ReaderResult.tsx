import { useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'

import type { ReaderAcceptedImage } from '../../../application/types/ReaderBatch.ts'
import type { ReaderRunResult } from '../../../application/types/ReaderResult.ts'
import type {
  ReaderResultExporter,
  ReaderResultExportFailure,
} from '../../../application/ports/ReaderResultExporter.ts'
import type { ReaderClipboard } from '../../clipboard/readerClipboard.ts'

import './ReaderResult.css'

/** State of the «copy» interaction. */
type CopyState = 'idle' | 'copying' | 'copied' | 'failed'

/** State of the «export all results» interaction. */
type ExportState = 'idle' | 'exporting' | 'failed'

/** File name offered to the browser for the exported workbook. */
const EXPORT_FILE_NAME = 'ConfidentScan-results.xlsx'

/** Generic export failure shown when no single file can be blamed. */
const GENERIC_EXPORT_ERROR = 'Не удалось сформировать XLSX-файл. Попробуйте ещё раз.'

/**
 * One entry of the result file list.
 *
 * The list is shown for the whole lifecycle of a batch: as soon as files are
 * accepted every one of them appears in it, disabled, so the user sees what is
 * queued before any result exists. Once the run finishes the entries that
 * produced a document become selectable, while a failed file stays in the list
 * disabled so the list never changes shape between the two states.
 */
interface ResultListEntry {
  /** Identifier of the task the entry belongs to. */
  readonly taskId: string

  /** Display name of the file the entry belongs to. */
  readonly name: string

  /** Whether the entry can be selected to show its recognized text. */
  readonly isSelectable: boolean
}

/**
 * Props of the {@link ReaderResult} component.
 *
 * The component is purely presentational and owns only the copy interaction:
 * it lets the user pick one of the recognized files, renders only that file's
 * text, offers a single «copy» action for it and reports the outcome of that
 * action. The clipboard is a narrow injected dependency, so the component never
 * reaches for the browser API on its own and a test can drive both the success
 * and the failure path.
 */
export interface ReaderResultProps {
  /** Result of the last run, or `null` when there is none. */
  readonly result: ReaderRunResult | null

  /** Accepted images of the batch, used to resolve per-file error names. */
  readonly files?: readonly ReaderAcceptedImage[]

  /** Whether a recognition run is currently in flight. */
  readonly isRunning?: boolean

  /** Clipboard port used by the «copy» action. */
  readonly clipboard: ReaderClipboard

  /**
   * Exporter that builds the `.xlsx` workbook of the whole batch.
   *
   * Injected by the caller so the component never imports the spreadsheet
   * library or the infrastructure layer itself and a test can drive the export
   * success and failure paths deterministically.
   */
  readonly exportService: ReaderResultExporter
}

/** Images used when the caller provides no batch. */
const NO_FILES: readonly ReaderAcceptedImage[] = []

/**
 * Result of a recognition run.
 *
 * Renders two working areas side by side: the files of the batch as a vertical
 * list on the left and the selected file's text in a single accessible,
 * read-only multiline field on the right. Both areas are rendered from the very
 * first display, so the layout never changes shape between the empty state, an
 * accepted batch, a run in flight and a finished run; the left column shows a
 * neutral empty state until files are accepted and then lists them, disabled,
 * before any result exists. The list becomes selectable once the run has
 * produced a result, so the user always sees what is queued instead of waiting
 * for the run to end. Switching the selection updates the field from the stored
 * per-file outcome without running the recognition again, and a file whose
 * result has not been received yet never shows another file's text. The first
 * successfully recognized file is selected automatically when a new result
 * arrives, so a single-file batch shows its text right away. A «copy» action
 * writes exactly the selected file's text — line breaks included — through the
 * injected clipboard port; a success message is shown only after the write
 * promise resolves, while a rejection reports the failure and leaves the field
 * selectable for manual copy. The copy action is disabled while no file is
 * selected, the selected text is empty or a run is in flight, so it can never
 * copy a stale or incomplete result. The absence of text and the per-file
 * failures are reported separately, so a partially successful batch is never
 * mistaken for a fully successful one and a failed file never hides the results
 * of the others. Both actions live in one row below the working areas and are
 * rendered from the first display, disabled whenever their rule does not allow
 * them.
 *
 * Args:
 *   props: Result, batch images and clipboard port described by
 *     {@link ReaderResultProps}.
 *
 * Returns:
 *   The rendered result section.
 */
function ReaderResult({
  result,
  files = NO_FILES,
  isRunning = false,
  clipboard,
  exportService,
}: ReaderResultProps) {
  const fieldRef = useRef<HTMLTextAreaElement>(null)
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const [exportState, setExportState] = useState<ExportState>('idle')
  const [exportError, setExportError] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() =>
    resolveDefaultTaskId(result),
  )
  const [previousResult, setPreviousResult] = useState<ReaderRunResult | null>(result)

  // A new result describes a new batch, so the previous selection is dropped and
  // the first successfully recognized file of the new batch is selected instead.
  // Adjusting the state during render keeps the field consistent with the list
  // on the very first render that shows the new result.
  if (result !== previousResult) {
    setPreviousResult(result)
    setSelectedTaskId(resolveDefaultTaskId(result))
    setExportState('idle')
    setExportError(null)
  }

  const listEntries = buildResultListEntries(result, files)
  const selectableEntries = listEntries.filter((entry) => entry.isSelectable)
  const selectedResultFile = result?.files.find((file) => file.taskId === selectedTaskId) ?? null
  const text = selectedResultFile?.document?.text ?? ''
  const hasText = text.length > 0
  const isSelectionSelectable = selectableEntries.some((entry) => entry.taskId === selectedTaskId)
  const isCopyDisabled = result === null || !isSelectionSelectable || !hasText || isRunning
  const hasAnyText = result?.files.some((file) => file.status === 'recognized') ?? false
  const failedFiles = result?.files.filter((file) => file.status === 'failed') ?? []
  const hasReceivedDocument =
    result?.files.some((file) => file.status === 'recognized' || file.status === 'empty') ?? false
  const isExportDisabled =
    result === null || !hasReceivedDocument || isRunning || exportState === 'exporting'

  /** Select a file's result and clear the previous copy feedback. */
  const handleSelect = (taskId: string): void => {
    if (taskId === selectedTaskId || !selectableEntries.some((entry) => entry.taskId === taskId)) {
      return
    }

    setSelectedTaskId(taskId)
    setCopyState('idle')
  }

  /** Copy the selected file's exact text and report the promise outcome. */
  const handleCopy = (): void => {
    if (isCopyDisabled) {
      return
    }

    setCopyState('copying')
    clipboard.writeText(text).then(
      () => setCopyState('copied'),
      () => {
        setCopyState('failed')
        // Move focus to the field so the user can select and copy manually.
        fieldRef.current?.focus()
      },
    )
  }

  /**
   * Build and download the workbook of every received result.
   *
   * The workbook is assembled entirely in memory and only then handed to the
   * browser, so no partial file is ever downloaded: a validation or
   * serialization failure reports an error next to the action and lets the user
   * retry. A second export cannot start while one is in flight.
   */
  const handleExport = (): void => {
    if (result === null || !hasReceivedDocument || isRunning || exportState === 'exporting') {
      return
    }

    setExportState('exporting')
    setExportError(null)
    exportService.toBlob(result, files).then(
      (outcome) => {
        if (!outcome.ok) {
          setExportState('failed')
          setExportError(describeExportFailure(outcome))
          return
        }

        try {
          downloadBlob(outcome.blob, EXPORT_FILE_NAME)
          setExportState('idle')
        } catch {
          setExportState('failed')
          setExportError(GENERIC_EXPORT_ERROR)
        }
      },
      () => {
        setExportState('failed')
        setExportError(GENERIC_EXPORT_ERROR)
      },
    )
  }

  /**
   * Move the selection between file tabs with the keyboard.
   *
   * Implements the ARIA tabs pattern: the arrow keys move the selection by one
   * position with wrapping, while Home and End jump to the first and last file.
   * Focus follows the selection so a keyboard-only user can reach every file.
   */
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (selectableEntries.length === 0) {
      return
    }

    const currentIndex = selectableEntries.findIndex((entry) => entry.taskId === selectedTaskId)
    const lastIndex = selectableEntries.length - 1
    let nextIndex: number

    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % selectableEntries.length
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex =
          currentIndex < 0
            ? lastIndex
            : (currentIndex - 1 + selectableEntries.length) % selectableEntries.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = lastIndex
        break
      default:
        return
    }

    event.preventDefault()
    const nextTaskId = selectableEntries[nextIndex]?.taskId
    if (nextTaskId === undefined) {
      return
    }

    handleSelect(nextTaskId)
    tabRefs.current.get(nextTaskId)?.focus()
  }

  return (
    <section className="reader-result" aria-label="Результат распознавания">
      <h2 className="reader-result__title">Результат распознавания</h2>

      <div className="reader-result__body">
        <div className="reader-result__files-column">
          <h3 className="reader-result__column-title" id="reader-result-files-heading">
            Файлы
          </h3>
          <div
            className="reader-result__files"
            role={listEntries.length > 0 ? 'tablist' : undefined}
            aria-labelledby={listEntries.length > 0 ? 'reader-result-files-heading' : undefined}
            data-testid="reader-result-files"
            data-disabled={isRunning}
          >
            {listEntries.length === 0 ? (
              <p className="reader-result__files-empty" data-testid="reader-result-files-empty">
                Нет загруженных файлов
              </p>
            ) : (
              listEntries.map((entry) => {
                const isSelected = entry.isSelectable && entry.taskId === selectedTaskId

                return (
                  <button
                    key={entry.taskId}
                    ref={(node) => {
                      if (node === null || !entry.isSelectable) {
                        tabRefs.current.delete(entry.taskId)
                      } else {
                        tabRefs.current.set(entry.taskId, node)
                      }
                    }}
                    type="button"
                    role="tab"
                    id={fileTabId(entry.taskId)}
                    className="reader-result__file"
                    data-testid="reader-result-file"
                    data-file-name={entry.name}
                    data-selected={isSelected}
                    data-disabled={!entry.isSelectable}
                    aria-selected={isSelected}
                    aria-controls="reader-result-text"
                    aria-disabled={!entry.isSelectable}
                    disabled={!entry.isSelectable}
                    tabIndex={isSelected ? 0 : -1}
                    title={entry.name}
                    onClick={() => handleSelect(entry.taskId)}
                    onKeyDown={handleTabKeyDown}
                  >
                    {entry.name}
                  </button>
                )
              })
            )}
          </div>
        </div>

        <div className="reader-result__field">
          <label className="reader-result__column-title" htmlFor="reader-result-text">
            Распознанный текст
          </label>
          <textarea
            ref={fieldRef}
            id="reader-result-text"
            className="reader-result__text"
            data-testid="reader-result"
            value={text}
            readOnly
            rows={10}
            spellCheck={false}
            role="tabpanel"
            aria-labelledby={selectedTaskId === null ? undefined : fileTabId(selectedTaskId)}
            aria-describedby="reader-result-copy-status"
            placeholder="Здесь появится распознанный текст."
          />
        </div>
      </div>

      <div className="reader-result__actions">
        <button
          type="button"
          className="reader-result__copy"
          data-testid="reader-copy"
          onClick={handleCopy}
          aria-disabled={isCopyDisabled}
          disabled={isCopyDisabled}
        >
          Копировать текст
        </button>
        <button
          type="button"
          className="reader-result__export"
          data-testid="reader-export"
          onClick={handleExport}
          aria-disabled={isExportDisabled}
          disabled={isExportDisabled}
        >
          Скачать все результаты (.xlsx)
        </button>
      </div>

      <div className="reader-result__status">
        <p
          className="reader-result__copy-status"
          id="reader-result-copy-status"
          data-testid="reader-copy-status"
          data-state={copyState}
          role="status"
          aria-live="polite"
        >
          {describeCopyState(copyState)}
        </p>

        <p
          className="reader-result__export-status"
          data-testid="reader-export-status"
          data-state={exportState}
          role="status"
          aria-live="polite"
        >
          {exportError ?? ''}
        </p>
      </div>

      {result !== null && !hasAnyText && (
        <p className="reader-result__notice" data-testid="reader-empty-notice">
          Текст не распознан ни в одном изображении.
        </p>
      )}

      {failedFiles.length > 0 && (
        <div className="reader-result__errors" data-testid="reader-partial-errors">
          <p className="reader-result__errors-title">
            Не удалось распознать файлы: {failedFiles.length}
          </p>
          <ul className="reader-result__errors-list">
            {failedFiles.map((file) => (
              <li className="reader-result__errors-item" key={file.taskId}>
                <span className="reader-result__errors-name">
                  {resolveFileName(file.taskId, files)}
                </span>
                <span className="reader-result__errors-reason">
                  {file.error?.message ?? 'Неизвестная ошибка распознавания.'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

/**
 * Resolve the task that should be selected for a freshly produced result.
 *
 * The first successfully recognized file in the order the files were selected
 * is chosen. When the batch recognized no usable text at all, nothing is
 * selected and the field stays empty, so the interface reports the absence of
 * text through its empty state instead of highlighting an empty result. Failed
 * files are never selected.
 *
 * Args:
 *   result: Result of the last run, or `null`.
 *
 * Returns:
 *   The task identifier to select, or `null` when there is no recognized file.
 */
function resolveDefaultTaskId(result: ReaderRunResult | null): string | null {
  if (result === null) {
    return null
  }

  return result.files.find((file) => file.status === 'recognized')?.taskId ?? null
}

/**
 * Build the entries of the result file list for the current lifecycle phase.
 *
 * Until a result exists every accepted file is listed from the batch and
 * disabled, so the user sees the whole queued batch as soon as the files are
 * accepted instead of waiting for recognition to start or finish. Once a result
 * exists the list is rebuilt from it in the same order, and each entry that
 * produced a document becomes selectable while a failed file stays disabled.
 * The left column therefore keeps the same shape across the whole lifecycle and
 * only falls back to its empty state when the batch is empty.
 *
 * Args:
 *   result: Result of the last run, or `null`.
 *   files: Accepted images of the batch, in selection order.
 *
 * Returns:
 *   The entries to render, in the order the files were selected.
 */
function buildResultListEntries(
  result: ReaderRunResult | null,
  files: readonly ReaderAcceptedImage[],
): readonly ResultListEntry[] {
  if (result !== null) {
    return result.files.map((file) => ({
      taskId: file.taskId,
      name: resolveFileName(file.taskId, files),
      isSelectable: file.document !== null,
    }))
  }

  return files.map((file) => ({
    taskId: file.id,
    name: file.name,
    isSelectable: false,
  }))
}

/** Build the DOM identifier of the tab that shows a file's result. */
function fileTabId(taskId: string): string {
  return `reader-result-file-${taskId}`
}

/**
 * Build the copy status text.
 *
 * Args:
 *   state: State of the copy interaction.
 *
 * Returns:
 *   A Russian sentence describing the outcome, or an empty string while idle.
 */
function describeCopyState(state: CopyState): string {
  switch (state) {
    case 'idle':
      return ''
    case 'copying':
      return 'Копирование…'
    case 'copied':
      return 'Текст скопирован в буфер обмена.'
    case 'failed':
      return 'Не удалось скопировать текст. Выделите текст в поле и скопируйте его вручную.'
  }
}

/**
 * Resolve the display name of a failed file.
 *
 * Args:
 *   taskId: Identifier of the failed task.
 *   files: Accepted images of the batch.
 *
 * Returns:
 *   The file name, falling back to the task identifier when it cannot be
 *   matched.
 */
function resolveFileName(taskId: string, files: readonly ReaderAcceptedImage[]): string {
  return files.find((file) => file.id === taskId)?.name ?? taskId
}

/**
 * Build the export error text for a failure outcome.
 *
 * Args:
 *   failure: Failure outcome of the export.
 *
 * Returns:
 *   A Russian sentence describing why the export could not be produced.
 */
function describeExportFailure(failure: ReaderResultExportFailure): string {
  switch (failure.code) {
    case 'cell_too_long':
      return `Результат файла «${failure.fileName}» слишком велик для одной ячейки Excel.`
    case 'too_many_line_breaks':
      return `В результате файла «${failure.fileName}» слишком много переносов строк для одной ячейки Excel.`
    case 'unresolved_file_name':
      return 'Не удалось сопоставить результат с исходным файлом. Экспорт невозможен.'
    case 'generation_failed':
      return GENERIC_EXPORT_ERROR
  }
}

/**
 * Download a blob through a temporary anchor and free its object URL.
 *
 * A short-lived anchor is appended to the document, activated and removed
 * again; the object URL created for the blob is always revoked in a `finally`
 * block, so it is released even when the activation throws and repeated
 * downloads cannot leak URLs. The data never leaves the user's device: the
 * blob is offered directly to the browser and no network request is made.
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

export default ReaderResult
