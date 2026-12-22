/**
 * Resolution of local OCR asset URLs against the deployment base URL.
 *
 * Every OCR engine serves its runtime assets (models, WASM cores, dictionaries)
 * from the application origin, never from an external CDN. The assets are
 * emitted into the static root, so their URL has to be resolved against the
 * deployment base (`base` in Vite) to keep working when the application is
 * deployed under a sub-path.
 *
 * This module is the single place that knows how the base URL is normalized;
 * the engine-specific asset modules (Tesseract.js, PaddleOCR) only declare the
 * relative paths.
 */

/** The deployment base URL, honouring a sub-path deployment (`base` in Vite). */
function deploymentBaseUrl(baseUrl: string | undefined): string {
  const base = baseUrl ?? import.meta.env.BASE_URL ?? '/'
  if (base === '' || base === './') {
    return '/'
  }
  return base.endsWith('/') ? base : `${base}/`
}

/**
 * Resolve a static asset path against the deployment base URL.
 *
 * Args:
 *   relativePath: Path relative to the static root, without a leading slash.
 *   baseUrl: Optional base URL override; defaults to `import.meta.env.BASE_URL`.
 *
 * Returns:
 *   An absolute URL that stays on the application origin, so it keeps working
 *   when the application is deployed under a sub-path.
 */
export function resolveOCRAssetUrl(relativePath: string, baseUrl?: string): string {
  const normalizedPath = relativePath.replace(/^\/+/, '')
  return `${deploymentBaseUrl(baseUrl)}${normalizedPath}`
}
