import type { Ref } from 'react'

import './ProcessingErrorBanner.css'

/**
 * Props of the {@link ProcessingErrorBanner} component.
 *
 * The component is purely presentational: it renders the message it is given
 * and never decides on its own whether a retry is possible. The caller owns the
 * batch state and tells the banner when the retry action can be used.
 */
export interface ProcessingErrorBannerProps {
  /**
   * Optional ref to the message paragraph.
   *
   * Used as a focus target when a run fails and no retry action is offered, so
   * keyboard users land on the explanation of the failure.
   */
  readonly messageRef?: Ref<HTMLParagraphElement>

  /**
   * Optional ref to the retry button.
   *
   * The page moves focus here when a run fails, so the most relevant action is
   * reachable without a manual tab.
   */
  readonly retryButtonRef?: Ref<HTMLButtonElement>

  /**
   * Message of a whole-batch failure, or `null` when there is nothing to show.
   *
   * A `null`, `undefined` or blank value renders nothing, so the caller can
   * pass the state straight through without guarding.
   */
  readonly message?: string | null

  /** Called when the user asks to run the batch again after a failure. */
  readonly onRetry?: () => void

  /**
   * Whether the retry action is currently unavailable.
   *
   * The retry button is disabled while the value is `true`, for example while a
   * run is already in flight or when the batch holds no documents to process.
   */
  readonly isRetryDisabled?: boolean
}

/**
 * Banner that reports a failure of a whole batch.
 *
 * The message is exposed through an assertive `role="alert"` live region so a
 * screen reader announces it as soon as it appears, while the optional retry
 * button lets the user start the batch again. The banner is only about a
 * batch-wide failure: a run in which individual documents failed still
 * completes, so the caller does not pass a message for it and the counts shown
 * by the processing status remain the single source of truth.
 *
 * Args:
 *   props: Message, retry callback and retry availability described by
 *     {@link ProcessingErrorBannerProps}.
 *
 * Returns:
 *   The rendered error banner, or `null` when there is no message to show.
 */
function ProcessingErrorBanner({
  messageRef,
  retryButtonRef,
  message = null,
  onRetry,
  isRetryDisabled = false,
}: ProcessingErrorBannerProps) {
  const text = message?.trim()
  if (!text) {
    return null
  }

  return (
    <section className="processing-error-banner" aria-label="Ошибка обработки пачки">
      <p ref={messageRef} className="processing-error-banner__message" role="alert" tabIndex={-1}>
        {text}
      </p>

      {onRetry !== undefined && (
        <button
          ref={retryButtonRef}
          type="button"
          className="processing-error-banner__retry"
          onClick={onRetry}
          aria-disabled={isRetryDisabled}
          disabled={isRetryDisabled}
        >
          Повторить запуск
        </button>
      )}
    </section>
  )
}

export default ProcessingErrorBanner
