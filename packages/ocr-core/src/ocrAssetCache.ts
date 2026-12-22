/**
 * Cache Storage layer for the local Tesseract.js assets.
 *
 * The language models and the WASM core are large and immutable for a given
 * pinned version, so they are cached in the browser Cache Storage (see the
 * storage requirements). Caching them once keeps the recognition fully offline
 * and avoids re-downloading several megabytes on every run, while still
 * serving the assets from the application origin only.
 */

import { TESSERACT_CORE_VERSION, listOCRAssetUrls } from './tesseractAssets.ts'

/**
 * Name of the Cache Storage bucket that holds the OCR assets.
 *
 * Derived from the pinned WASM core version so that upgrading Tesseract.js
 * automatically switches to a fresh bucket. The old, now unused bucket is
 * ignored, so a core or language model upgrade can never serve stale bytes
 * from a previous version — invalidation cannot be forgotten.
 */
export const OCR_ASSET_CACHE_NAME = `confidentscan-ocr-assets-v${TESSERACT_CORE_VERSION}`

/**
 * Reasons why populating or reading the OCR asset cache can fail.
 *
 * Declared as a constant tuple so the matching union type can be derived and
 * the codes can be inspected at runtime.
 */
export const OCR_ASSET_CACHE_ERROR_CODES = [
  'cache_storage_unavailable',
  'fetch_unavailable',
  'network_error',
  'cache_write_failed',
] as const

/** Machine-readable reason for an OCR asset cache failure. */
export type OCRAssetCacheErrorCode = (typeof OCR_ASSET_CACHE_ERROR_CODES)[number]

/** Error thrown when the OCR asset cache cannot be used. */
export class OCRAssetCacheError extends Error {
  /** Stable reason for the failure. */
  readonly code: OCRAssetCacheErrorCode

  constructor(code: OCRAssetCacheErrorCode, message: string) {
    super(message)
    this.name = 'OCRAssetCacheError'
    this.code = code
  }
}

/**
 * Minimal subset of the Cache Storage `Cache` interface used by this module.
 *
 * Declared structurally so tests can inject a lightweight fake without a full
 * browser environment.
 */
export interface OCRAssetCache {
  /** Return the cached response for `request`, or `undefined` on a miss. */
  match(request: string): Promise<Response | undefined>

  /** Store `response` under `request`. */
  put(request: string, response: Response): Promise<void>
}

/**
 * Minimal subset of the Cache Storage `CacheStorage` interface used here.
 *
 * Declared structurally so the browser `caches` object can be passed directly.
 */
export interface OCRAssetCacheStorage {
  /** Open (creating if needed) the named cache. */
  open(name: string): Promise<OCRAssetCache>

  /** Delete the named cache; resolves to `true` when a cache was removed. */
  delete(name: string): Promise<boolean>

  /** Check whether the named cache exists. */
  has(name: string): Promise<boolean>
}

/** Options that tune cache access; mainly used for testing and sub-path deploys. */
export interface OCRAssetCacheOptions {
  /** Cache bucket name; defaults to {@link OCR_ASSET_CACHE_NAME}. */
  readonly cacheName?: string

  /** Base URL override; defaults to `import.meta.env.BASE_URL`. */
  readonly baseUrl?: string

  /** Cache Storage implementation; defaults to `globalThis.caches`. */
  readonly cacheStorage?: OCRAssetCacheStorage

  /** Fetch implementation; defaults to `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch
}

/** Outcome of {@link precacheOCRAssets}. */
export interface OCRAssetPrecacheResult {
  /** Name of the cache bucket that was populated. */
  readonly cacheName: string

  /** URLs that were downloaded and stored during this call. */
  readonly stored: readonly string[]

  /** URLs that were already present in the cache and left untouched. */
  readonly reused: readonly string[]
}

/** Resolve the cache storage implementation, or fail with a stable error code. */
function resolveCacheStorage(options: OCRAssetCacheOptions): OCRAssetCacheStorage {
  const storage = options.cacheStorage ?? globalThis.caches
  if (!storage) {
    throw new OCRAssetCacheError(
      'cache_storage_unavailable',
      'Cache Storage is not available in this environment',
    )
  }
  return storage
}

/**
 * Download every local OCR asset and store it in the Cache Storage.
 *
 * Assets already present in the cache are reused, so calling this repeatedly
 * only fetches what is missing. Every asset is served from the application
 * origin; no external CDN is contacted.
 *
 * Args:
 *   options: Optional cache name, base URL and injected implementations.
 *
 * Returns:
 *   The list of stored and reused asset URLs.
 *
 * Raises:
 *   OCRAssetCacheError: When Cache Storage is unavailable, an asset cannot be
 *     fetched, or the response cannot be written to the cache.
 */
export async function precacheOCRAssets(
  options: OCRAssetCacheOptions = {},
): Promise<OCRAssetPrecacheResult> {
  const storage = resolveCacheStorage(options)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new OCRAssetCacheError('fetch_unavailable', 'Fetch is not available in this environment')
  }

  const cacheName = options.cacheName ?? OCR_ASSET_CACHE_NAME
  const cache = await storage.open(cacheName)
  const urls = listOCRAssetUrls(options.baseUrl)

  const stored: string[] = []
  const reused: string[] = []

  for (const url of urls) {
    if (await cache.match(url)) {
      reused.push(url)
      continue
    }

    const response = await fetchImpl(url)
    if (!response.ok) {
      throw new OCRAssetCacheError(
        'network_error',
        `Failed to fetch OCR asset ${url}: ${response.status} ${response.statusText}`,
      )
    }

    try {
      await cache.put(url, response)
    } catch (error) {
      throw new OCRAssetCacheError(
        'cache_write_failed',
        `Failed to cache OCR asset ${url}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    stored.push(url)
  }

  return { cacheName, stored, reused }
}

/**
 * Check whether every local OCR asset is present in the Cache Storage.
 *
 * Args:
 *   options: Optional cache name, base URL and injected implementations.
 *
 * Returns:
 *   `true` when all assets are cached; `false` when any is missing or when
 *   Cache Storage is not available.
 */
export async function isOCRAssetCacheReady(options: OCRAssetCacheOptions = {}): Promise<boolean> {
  const storage = options.cacheStorage ?? globalThis.caches
  if (!storage) {
    return false
  }

  const cacheName = options.cacheName ?? OCR_ASSET_CACHE_NAME
  if (!(await storage.has(cacheName))) {
    return false
  }

  const cache = await storage.open(cacheName)
  const urls = listOCRAssetUrls(options.baseUrl)

  for (const url of urls) {
    if (!(await cache.match(url))) {
      return false
    }
  }

  return true
}

/**
 * Remove the OCR asset cache.
 *
 * Args:
 *   options: Optional cache name and injected implementations.
 *
 * Returns:
 *   `true` when a cache bucket was removed, `false` when it did not exist or
 *   Cache Storage is not available.
 */
export async function clearOCRAssetCache(options: OCRAssetCacheOptions = {}): Promise<boolean> {
  const storage = options.cacheStorage ?? globalThis.caches
  if (!storage) {
    return false
  }

  return storage.delete(options.cacheName ?? OCR_ASSET_CACHE_NAME)
}
