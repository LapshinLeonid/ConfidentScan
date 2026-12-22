/** Default external URLs rewritten to same-origin paths. */
export declare const OCR_CDN_REWRITES: readonly (readonly [string, string])[]

/** External hosts the production bundle must never reference. */
export declare const FORBIDDEN_CDN_HOSTS: readonly string[]

/**
 * Rewrite the external CDN defaults in `content` to same-origin paths.
 *
 * Args:
 *   content: JavaScript source that may carry the library defaults.
 *
 * Returns:
 *   The content with every known default replaced by a local path.
 */
export declare function rewriteOcrCdnDefaults(content: string): string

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
export declare function assertNoExternalCdn(content: string, label: string): void
