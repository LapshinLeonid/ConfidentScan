// Shared rules for the external URLs that `tesseract.js` ships inside its own
// code as defaults.
//
// The application always hands the OCR engine explicit `workerPath`,
// `langPath` and `corePath` values pointing at the files copied into the
// application's `public/` directory by `scripts/sync-ocr-assets.mjs`, so these
// defaults are never used at runtime.
// They are, however, still present in the emitted JavaScript and would
// otherwise trip the production CDN audit in `Dockerfile`.
//
// `scripts/sync-ocr-assets.mjs` applies the same idea to the standalone worker
// script; `vite.config.ts` uses this module to rewrite the defaults while the
// bundle chunks are still being rendered, i.e. before their content hashes are
// computed, so an asset file name always matches its contents.

/** Default external URLs rewritten to same-origin paths. */
export const OCR_CDN_REWRITES = [['https://cdn.jsdelivr.net/npm/tesseract.js@v', '/tesseract/']]

// External hosts the production bundle must never reference. Kept in sync with
// the audit expression in `Dockerfile`.
export const FORBIDDEN_CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'raw.githubusercontent.com',
]

/**
 * Rewrite the external CDN defaults in `content` to same-origin paths.
 *
 * Args:
 *   content: JavaScript source that may carry the library defaults.
 *
 * Returns:
 *   The content with every known default replaced by a local path.
 */
export const rewriteOcrCdnDefaults = (content) =>
  OCR_CDN_REWRITES.reduce((result, [from, to]) => result.split(from).join(to), content)

/**
 * Throw when `content` still references an external CDN host.
 *
 * Args:
 *   content: JavaScript source to check.
 *   label: Human-readable description of `content` used in the error.
 *
 * Raises:
 *   Error: When a forbidden CDN host is still present.
 */
export const assertNoExternalCdn = (content, label) => {
  for (const host of FORBIDDEN_CDN_HOSTS) {
    if (content.includes(`//${host}`)) {
      throw new Error(
        `The production bundle still references an external CDN: ${label} -> ${host}. ` +
          'Check the default URLs in the pinned tesseract.js version.',
      )
    }
  }
}
