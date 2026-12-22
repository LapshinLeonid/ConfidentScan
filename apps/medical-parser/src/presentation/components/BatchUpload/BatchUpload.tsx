import { useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react'

import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingStatus } from '@/domain/document/ProcessingStatus.ts'
import { SUPPORTED_IMAGE_EXTENSIONS, SUPPORTED_IMAGE_MIME_TYPES } from '@/shared/config/upload.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

import './BatchUpload.css'

/**
 * `accept` value for the file input.
 *
 * Both the supported MIME types and the file extensions are advertised so that
 * the native dialog filters the files it offers. The value is derived from the
 * shared upload configuration so it cannot drift away from the validation
 * rules used by the application service.
 */
const ACCEPT_ATTRIBUTE = [...SUPPORTED_IMAGE_MIME_TYPES, ...SUPPORTED_IMAGE_EXTENSIONS].join(',')

/**
 * Russian labels shown to the user for each known document status.
 *
 * The keys are the machine-readable {@link ProcessingStatus} values that stay
 * exposed through the `data-status` attribute; the values are the localized
 * captions rendered inside the status badge. Keeping the mapping in one place
 * means a new status only has to be added here.
 */
const STATUS_LABELS: Readonly<Record<string, string>> = {
  uploaded: 'Загружен',
  preprocessing: 'Подготовка',
  recognizing: 'Распознаётся',
  extracting: 'Извлечение полей',
  completed: 'Готово',
  failed: 'Ошибка',
}

/**
 * Props of the {@link BatchUpload} component.
 *
 * The component is purely presentational: it never decodes images, performs
 * network requests or writes to storage. Files selected or dropped by the user
 * are reported through {@link BatchUploadProps.onFilesSelected}, and the lists
 * shown to the user are provided by the caller from the result of the upload
 * service.
 */
export interface BatchUploadProps {
  /** Documents accepted from the upload service, in their original order. */
  readonly documents?: readonly Document[]

  /** Files rejected by the upload service, each with a reason. */
  readonly rejected?: readonly RejectedFile[]

  /** Called with the files chosen in the dialog or dropped onto the zone. */
  readonly onFilesSelected?: (files: readonly File[]) => void

  /** Called with the identifier of a document the user wants to remove. */
  readonly onRemoveDocument?: (documentId: string) => void

  /** Called with a rejected file the user wants to remove. */
  readonly onRemoveRejected?: (rejectedFile: RejectedFile) => void

  /**
   * Whether processing has already started.
   *
   * While `true`, the batch is frozen: files can no longer be added or removed.
   * During the first stage of the pipeline this is always `false`.
   */
  readonly isProcessingStarted?: boolean
}

/** Payload extracted from a drop event. */
interface DropPayload {
  /** Files that can be handed to the upload service. */
  readonly files: readonly File[]

  /** Whether at least one dropped item was a directory. */
  readonly hasDirectory: boolean

  /** Whether at least one dropped item was not a regular file. */
  readonly hasUnsupported: boolean
}

/**
 * Presentational batch upload control.
 *
 * Renders a drop zone that is also a button (so it can be activated with the
 * mouse and the keyboard), a visually hidden multiple file input and the list
 * of accepted and rejected files with a live counter. Images are never
 * previewed or opened in a viewer.
 *
 * Args:
 *   props: Accepted documents, rejected files and the callbacks described by
 *     {@link BatchUploadProps}.
 *
 * Returns:
 *   The rendered upload control.
 */
function BatchUpload({
  documents = [],
  rejected = [],
  onFilesSelected,
  onRemoveDocument,
  onRemoveRejected,
  isProcessingStarted = false,
}: BatchUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)
  const [isDragging, setIsDragging] = useState(false)
  const [dropMessage, setDropMessage] = useState<string | null>(null)

  const totalCount = documents.length + rejected.length

  /** Open the native file dialog associated with the hidden input. */
  const openFileDialog = (): void => {
    inputRef.current?.click()
  }

  /** Keep the dialog operable from the keyboard in addition to the mouse. */
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault()
      openFileDialog()
    }
  }

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const selected = event.currentTarget.files
    const files = selected === null ? [] : Array.from(selected)

    // Reset the input so that the same file can be chosen again later. The
    // previously captured File objects stay valid.
    event.currentTarget.value = ''

    if (files.length === 0) {
      // The dialog was cancelled: keep the already selected batch untouched.
      return
    }

    setDropMessage(null)
    onFilesSelected?.(files)
  }

  const handleDragEnter = (event: DragEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragging(true)
  }

  const handleDragOver = (event: DragEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }

  const handleDragLeave = (event: DragEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragging(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDragging(false)

    const { files, hasDirectory, hasUnsupported } = extractDropPayload(event.dataTransfer)

    if (files.length > 0) {
      setDropMessage(null)
      onFilesSelected?.(files)
      return
    }

    if (hasDirectory) {
      setDropMessage('Папки не поддерживаются. Перетащите отдельные файлы изображений.')
      return
    }

    if (hasUnsupported) {
      setDropMessage('Перетащите файлы изображений в формате JPEG, PNG или WebP.')
      return
    }

    setDropMessage('Не удалось получить файлы. Выберите изображения через диалог.')
  }

  const dropzoneClassName = isDragging
    ? 'batch-upload__dropzone batch-upload__dropzone--active'
    : 'batch-upload__dropzone'

  return (
    <section className="batch-upload" aria-label="Пакетная загрузка изображений">
      <h2 className="batch-upload__title">Загрузка изображений</h2>

      <button
        type="button"
        className={dropzoneClassName}
        disabled={isProcessingStarted}
        onClick={openFileDialog}
        onKeyDown={handleKeyDown}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label="Область загрузки изображений: нажмите, чтобы выбрать файлы, или перетащите их сюда"
        aria-describedby="batch-upload-hint"
      >
        <span className="batch-upload__dropzone-text">
          Выберите изображения или перетащите их сюда
        </span>
        <span className="batch-upload__dropzone-hint" id="batch-upload-hint">
          Поддерживаются JPEG, PNG и WebP
        </span>
      </button>

      <input
        ref={inputRef}
        type="file"
        multiple
        disabled={isProcessingStarted}
        accept={ACCEPT_ATTRIBUTE}
        className="batch-upload__input"
        data-testid="batch-upload-input"
        aria-label="Выбрать изображения"
        tabIndex={-1}
        onChange={handleInputChange}
      />

      <p className="batch-upload__counter" role="status" aria-live="polite">
        {formatCounter(documents.length, rejected.length)}
      </p>

      {dropMessage !== null && (
        <p className="batch-upload__error" role="alert">
          {dropMessage}
        </p>
      )}

      {totalCount === 0 ? (
        <p className="batch-upload__empty">Файлы ещё не выбраны.</p>
      ) : (
        <ul className="batch-upload__list">
          {documents.map((document) => (
            <li
              className="batch-upload__item"
              key={document.id}
              data-testid="batch-upload-document"
              data-file-name={document.image.name}
            >
              <div className="batch-upload__item-info">
                <span className="batch-upload__item-name" title={document.image.name}>
                  {document.image.name}
                </span>
                <span className="batch-upload__item-meta">
                  {formatFileSize(document.image.blob.size)} · {document.image.width} ×{' '}
                  {document.image.height}
                </span>
                {document.ocrError !== undefined && (
                  <span className="batch-upload__reason" data-error-code={document.ocrError.code}>
                    {document.ocrError.message}
                  </span>
                )}
                {document.processingError !== undefined && (
                  <span className="batch-upload__reason" data-error-code="processing_error">
                    {document.processingError}
                  </span>
                )}
              </div>
              <span className="batch-upload__badge" data-status={document.status}>
                {formatStatus(document.status)}
              </span>
              <button
                type="button"
                className="batch-upload__remove"
                onClick={() => onRemoveDocument?.(document.id)}
                disabled={isProcessingStarted}
                aria-label={`Удалить ${document.image.name}`}
              >
                Удалить
              </button>
            </li>
          ))}

          {rejected.map((file, index) => (
            <li
              className="batch-upload__item batch-upload__item--rejected"
              key={`${file.fileName}-${file.errorCode}-${index}`}
              data-testid="batch-upload-rejected"
              data-file-name={file.fileName}
              data-error-code={file.errorCode}
            >
              <div className="batch-upload__item-info">
                <span className="batch-upload__item-name" title={file.fileName}>
                  {file.fileName}
                </span>
                <span className="batch-upload__item-meta" data-error-code={file.errorCode}>
                  Код ошибки: {file.errorCode}
                </span>
                <span className="batch-upload__reason">{file.reason}</span>
              </div>
              <span className="batch-upload__badge batch-upload__badge--rejected">Отклонён</span>
              <button
                type="button"
                className="batch-upload__remove"
                onClick={() => onRemoveRejected?.(file)}
                disabled={isProcessingStarted}
                aria-label={`Удалить ${file.fileName}`}
              >
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * Extract the uploadable files from a drop event.
 *
 * Only regular files are returned. Directories and non-file items are flagged
 * separately so the caller can show a precise message instead of silently
 * ignoring the drop or crashing on an unsupported entry.
 */
function extractDropPayload(dataTransfer: DataTransfer | null): DropPayload {
  const files: File[] = []
  let hasDirectory = false
  let hasUnsupported = false

  if (dataTransfer === null) {
    return { files, hasDirectory, hasUnsupported }
  }

  const items = Array.from(dataTransfer.items ?? [])
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== 'file') {
        hasUnsupported = true
        continue
      }

      const entry = item.webkitGetAsEntry()
      if (entry !== null && entry.isDirectory) {
        hasDirectory = true
        continue
      }

      const file = item.getAsFile()
      if (file === null) {
        hasUnsupported = true
        continue
      }

      files.push(file)
    }

    return { files, hasDirectory, hasUnsupported }
  }

  for (const file of Array.from(dataTransfer.files ?? [])) {
    files.push(file)
  }

  return { files, hasDirectory, hasUnsupported }
}

/** Build the live counter text from the accepted and rejected counts. */
function formatCounter(acceptedCount: number, rejectedCount: number): string {
  return `Выбрано: ${acceptedCount} ${pluralizeFile(acceptedCount)} / Отклонено: ${rejectedCount}`
}

/**
 * Build the user-facing caption for a document status.
 *
 * Known statuses are translated through {@link STATUS_LABELS}. An unknown or
 * future status has no caption, so the raw value is returned as a safe fallback
 * instead of crashing; the machine-readable value stays available through the
 * `data-status` attribute.
 */
function formatStatus(status: ProcessingStatus): string {
  return STATUS_LABELS[status] ?? status
}

/** Pick the Russian plural form of the word "файл" for a count. */
function pluralizeFile(count: number): string {
  const mod10 = count % 10
  const mod100 = count % 100

  if (mod10 === 1 && mod100 !== 11) {
    return 'файл'
  }

  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return 'файла'
  }

  return 'файлов'
}

/** Format a byte count into a short human-readable string. */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} Б`
  }

  const kibibytes = bytes / 1024
  if (kibibytes < 1024) {
    return `${formatNumber(kibibytes)} КиБ`
  }

  return `${formatNumber(kibibytes / 1024)} МиБ`
}

/** Format a number with at most one fractional digit. */
function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export default BatchUpload
