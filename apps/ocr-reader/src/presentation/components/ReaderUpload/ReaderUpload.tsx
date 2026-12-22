import { useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react'

import type {
  ReaderAcceptedImage,
  ReaderRejectedFile,
} from '../../../application/types/ReaderBatch.ts'
import {
  MAX_BATCH_SIZE,
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIME_TYPES,
} from '../../../shared/config/upload.ts'
import { describeFileError } from '../../messages/fileErrorMessages.ts'

import './ReaderUpload.css'

/**
 * Identifier of the upload-limits hint referenced by the drop zone.
 *
 * The drop zone points at the hint through `aria-describedby`, so the accepted
 * formats and the numeric limits are announced together with the zone name.
 */
const LIMITS_HINT_ID = 'reader-upload-hint'

/**
 * `accept` value of the file input.
 *
 * Both the supported MIME types and the file extensions are advertised so the
 * native dialog filters the files it offers. The value is derived from the
 * shared upload configuration so it cannot drift away from the validation the
 * upload service performs.
 */
const ACCEPT_ATTRIBUTE = [...SUPPORTED_IMAGE_MIME_TYPES, ...SUPPORTED_IMAGE_EXTENSIONS].join(',')

/**
 * Props of the {@link ReaderUpload} component.
 *
 * The component is purely presentational: it never decodes images, performs
 * network requests or writes to storage. Selected or dropped files are reported
 * through {@link ReaderUploadProps.onFilesSelected}, and the accepted and
 * rejected lists are provided by the caller from the upload service result.
 */
export interface ReaderUploadProps {
  /** Images accepted into the batch, in their original order. */
  readonly files?: readonly ReaderAcceptedImage[]

  /** Files rejected while accepting the batch, each with a reason. */
  readonly rejected?: readonly ReaderRejectedFile[]

  /** Called with the files chosen in the dialog or dropped onto the zone. */
  readonly onFilesSelected?: (files: readonly File[]) => void

  /** Called with the identifier of an accepted image the user wants to remove. */
  readonly onRemoveFile?: (fileId: string) => void

  /** Called with a rejected entry the user wants to remove. */
  readonly onRemoveRejected?: (rejectedFile: ReaderRejectedFile) => void

  /**
   * Whether a recognition run is in flight.
   *
   * While `true` the batch is frozen: files can no longer be added or removed.
   */
  readonly isRunning?: boolean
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
 * previewed or opened in a viewer, and the batch is frozen while a run is in
 * flight.
 *
 * Args:
 *   props: Accepted images, rejected files and the callbacks described by
 *     {@link ReaderUploadProps}.
 *
 * Returns:
 *   The rendered upload control.
 */
function ReaderUpload({
  files = [],
  rejected = [],
  onFilesSelected,
  onRemoveFile,
  onRemoveRejected,
  isRunning = false,
}: ReaderUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)
  const [isDragging, setIsDragging] = useState(false)
  const [dropMessage, setDropMessage] = useState<string | null>(null)

  const totalCount = files.length + rejected.length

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
    const selectedFiles = selected === null ? [] : Array.from(selected)

    // Reset the input so the same file can be chosen again later. The captured
    // File objects stay valid.
    event.currentTarget.value = ''

    if (selectedFiles.length === 0) {
      // The dialog was cancelled: keep the already selected batch untouched.
      return
    }

    setDropMessage(null)
    onFilesSelected?.(selectedFiles)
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

    const { files: dropped, hasDirectory, hasUnsupported } = extractDropPayload(event.dataTransfer)

    if (dropped.length > 0) {
      setDropMessage(null)
      onFilesSelected?.(dropped)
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
    ? 'reader-upload__dropzone reader-upload__dropzone--active'
    : 'reader-upload__dropzone'

  return (
    <section className="reader-upload" aria-label="Загрузка изображений">
      <h2 className="reader-upload__title">Загрузка изображений</h2>

      <button
        type="button"
        className={dropzoneClassName}
        disabled={isRunning}
        onClick={openFileDialog}
        onKeyDown={handleKeyDown}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label="Область загрузки изображений: нажмите, чтобы выбрать файлы, или перетащите их сюда"
        aria-describedby={LIMITS_HINT_ID}
      >
        <span className="reader-upload__dropzone-text">
          Выберите изображения или перетащите их сюда
        </span>
      </button>

      <p className="reader-upload__limits" id={LIMITS_HINT_ID}>
        {formatUploadLimits()}
      </p>

      <input
        ref={inputRef}
        type="file"
        multiple
        disabled={isRunning}
        accept={ACCEPT_ATTRIBUTE}
        className="reader-upload__input"
        data-testid="reader-file-input"
        aria-label="Выбрать изображения"
        tabIndex={-1}
        onChange={handleInputChange}
      />

      <p className="reader-upload__counter" role="status" aria-live="polite">
        {formatCounter(files.length, rejected.length)}
      </p>

      {dropMessage !== null && (
        <p className="reader-upload__error" role="alert">
          {dropMessage}
        </p>
      )}

      {totalCount === 0 ? (
        <p className="reader-upload__empty">Файлы ещё не выбраны.</p>
      ) : (
        <ul className="reader-upload__list">
          {files.map((file) => (
            <li
              className="reader-upload__item"
              key={file.id}
              data-testid="reader-file"
              data-file-name={file.name}
            >
              <div className="reader-upload__item-info">
                <span className="reader-upload__item-name" title={file.name}>
                  {file.name}
                </span>
                <span className="reader-upload__item-meta">
                  {formatFileSize(file.size)} · {file.width} × {file.height}
                </span>
              </div>
              <button
                type="button"
                className="reader-upload__remove"
                onClick={() => onRemoveFile?.(file.id)}
                disabled={isRunning}
                aria-label={`Удалить ${file.name}`}
              >
                Удалить
              </button>
            </li>
          ))}

          {rejected.map((file, index) => (
            <li
              className="reader-upload__item reader-upload__item--rejected"
              key={`${file.fileName}-${file.code}-${index}`}
              data-testid="reader-rejected"
              data-file-name={file.fileName}
              data-error-code={file.code}
            >
              <div className="reader-upload__item-info">
                <span className="reader-upload__item-name" title={file.fileName}>
                  {file.fileName}
                </span>
                <span className="reader-upload__reason">{describeFileError(file.code)}</span>
              </div>
              <span className="reader-upload__badge reader-upload__badge--rejected">Отклонён</span>
              <button
                type="button"
                className="reader-upload__remove"
                onClick={() => onRemoveRejected?.(file)}
                disabled={isRunning}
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
 * Build the short upload-limits line shown under the drop zone.
 *
 * Every numeric value is derived from the shared configuration, so the hint can
 * never drift away from the validation the upload service performs. The
 * formats are listed in the product wording used across the reader.
 *
 * Returns:
 *   A single Russian line describing the accepted formats and limits, for
 *   example `JPG, PNG, WebP · до 30 изображений · до 25 МиБ и 40 Мп на файл`.
 */
function formatUploadLimits(): string {
  const maxFileSizeMebibytes = Math.round(MAX_FILE_SIZE_BYTES / (1024 * 1024))
  const maxImageMegapixels = Math.round(MAX_IMAGE_PIXELS / 1_000_000)

  return (
    `JPG, PNG, WebP · до ${MAX_BATCH_SIZE} изображений · ` +
    `до ${maxFileSizeMebibytes} МиБ и ${maxImageMegapixels} Мп на файл`
  )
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

export default ReaderUpload
