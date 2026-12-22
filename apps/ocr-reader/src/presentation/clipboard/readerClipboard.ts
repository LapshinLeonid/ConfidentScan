/**
 * Narrow clipboard port of the reader result.
 *
 * The result view never reaches for the Clipboard API directly: it depends on
 * this single-method port, so the browser integration is a presentation-owned
 * dependency and a test can inject a fake that resolves or rejects on demand.
 * The port is deliberately tiny and neutral: it only writes text and never
 * reads the clipboard, so no data is ever pulled from the user's environment.
 */
export interface ReaderClipboard {
  /**
   * Write the given text to the clipboard.
   *
   * Args:
   *   text: Exact text to place on the clipboard, newlines included.
   *
   * Returns:
   *   A promise that resolves once the text has been written and rejects when
   *   the browser refuses or the Clipboard API is unavailable.
   */
  readonly writeText: (text: string) => Promise<void>
}

/**
 * Build the browser-backed clipboard port.
 *
 * The adapter resolves the Clipboard API lazily on every write, so it always
 * sees the API of the current secure context instead of a value captured at
 * import time. When the API is missing — an insecure context or an older
 * browser — the write rejects with an accessible error, which lets the result
 * view report the failure and fall back to manual selection.
 *
 * Returns:
 *   A {@link ReaderClipboard} backed by `navigator.clipboard.writeText`.
 */
export function createBrowserReaderClipboard(): ReaderClipboard {
  return {
    writeText: (text) => {
      const clipboard = (globalThis.navigator as Navigator | undefined)?.clipboard
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        return Promise.reject(
          new Error('Буфер обмена недоступен. Выделите текст и скопируйте его вручную.'),
        )
      }

      return clipboard.writeText(text)
    },
  }
}
