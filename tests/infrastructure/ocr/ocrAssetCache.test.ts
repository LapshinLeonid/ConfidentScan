import { describe, expect, it, vi } from 'vitest'

import {
  OCR_ASSET_CACHE_NAME,
  OCRAssetCacheError,
  clearOCRAssetCache,
  isOCRAssetCacheReady,
  precacheOCRAssets,
  type OCRAssetCache,
  type OCRAssetCacheStorage,
} from '@confidentscan/ocr-core'
import { TESSERACT_CORE_VERSION, listOCRAssetUrls } from '@confidentscan/ocr-core'

describe('OCR_ASSET_CACHE_NAME', () => {
  it('embeds the pinned WASM core version so a core upgrade invalidates the cache', () => {
    expect(OCR_ASSET_CACHE_NAME).toBe(`confidentscan-ocr-assets-v${TESSERACT_CORE_VERSION}`)
    expect(OCR_ASSET_CACHE_NAME).toContain(TESSERACT_CORE_VERSION)
  })
})

/** In-memory Cache Storage fake backed by a `Map` per cache bucket. */
class FakeCache implements OCRAssetCache {
  readonly entries = new Map<string, Response>()

  match(request: string): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(request))
  }

  put(request: string, response: Response): Promise<void> {
    this.entries.set(request, response)
    return Promise.resolve()
  }
}

/** In-memory Cache Storage fake that mimics the browser `caches` object. */
class FakeCacheStorage implements OCRAssetCacheStorage {
  readonly buckets = new Map<string, FakeCache>()

  open(name: string): Promise<FakeCache> {
    let cache = this.buckets.get(name)
    if (!cache) {
      cache = new FakeCache()
      this.buckets.set(name, cache)
    }
    return Promise.resolve(cache)
  }

  delete(name: string): Promise<boolean> {
    return Promise.resolve(this.buckets.delete(name))
  }

  has(name: string): Promise<boolean> {
    return Promise.resolve(this.buckets.has(name))
  }
}

const okFetch = () => vi.fn(() => Promise.resolve(new Response('asset', { status: 200 })))

describe('precacheOCRAssets', () => {
  it('downloads every local asset and stores it in the cache', async () => {
    const cacheStorage = new FakeCacheStorage()
    const fetchImpl = okFetch()

    const result = await precacheOCRAssets({ cacheStorage, fetchImpl, baseUrl: '/' })

    expect(result.cacheName).toBe(OCR_ASSET_CACHE_NAME)
    expect(result.stored).toEqual(listOCRAssetUrls('/'))
    expect(result.reused).toEqual([])
    expect(fetchImpl).toHaveBeenCalledTimes(listOCRAssetUrls('/').length)
    await expect(isOCRAssetCacheReady({ cacheStorage, baseUrl: '/' })).resolves.toBe(true)
  })

  it('reuses already cached assets on a second run', async () => {
    const cacheStorage = new FakeCacheStorage()
    const fetchImpl = okFetch()

    await precacheOCRAssets({ cacheStorage, fetchImpl, baseUrl: '/' })
    const second = await precacheOCRAssets({ cacheStorage, fetchImpl, baseUrl: '/' })

    expect(second.stored).toEqual([])
    expect(second.reused).toEqual(listOCRAssetUrls('/'))
    expect(fetchImpl).toHaveBeenCalledTimes(listOCRAssetUrls('/').length)
  })

  it('honours a custom cache name', async () => {
    const cacheStorage = new FakeCacheStorage()

    const result = await precacheOCRAssets({
      cacheStorage,
      fetchImpl: okFetch(),
      cacheName: 'custom-ocr-cache',
    })

    expect(result.cacheName).toBe('custom-ocr-cache')
    expect(cacheStorage.buckets.has('custom-ocr-cache')).toBe(true)
  })

  it('raises a network_error when an asset cannot be fetched', async () => {
    const cacheStorage = new FakeCacheStorage()
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('', { status: 404 })))

    await expect(precacheOCRAssets({ cacheStorage, fetchImpl })).rejects.toMatchObject({
      name: 'OCRAssetCacheError',
      code: 'network_error',
    })
  })

  it('raises a cache_write_failed error when the cache rejects a write', async () => {
    const failing: OCRAssetCacheStorage = {
      open: () =>
        Promise.resolve({
          match: () => Promise.resolve(undefined),
          put: () => Promise.reject(new Error('quota')),
        }),
      delete: () => Promise.resolve(false),
      has: () => Promise.resolve(false),
    }

    await expect(
      precacheOCRAssets({ cacheStorage: failing, fetchImpl: okFetch() }),
    ).rejects.toBeInstanceOf(OCRAssetCacheError)
    await expect(
      precacheOCRAssets({ cacheStorage: failing, fetchImpl: okFetch() }),
    ).rejects.toMatchObject({
      code: 'cache_write_failed',
    })
  })

  it('raises a cache_storage_unavailable error without Cache Storage', async () => {
    const previous = globalThis.caches
    Reflect.deleteProperty(globalThis, 'caches')

    try {
      await expect(precacheOCRAssets({ fetchImpl: okFetch() })).rejects.toMatchObject({
        code: 'cache_storage_unavailable',
      })
    } finally {
      if (previous !== undefined) {
        Object.defineProperty(globalThis, 'caches', { value: previous, configurable: true })
      }
    }
  })

  it('raises a fetch_unavailable error without a fetch implementation', async () => {
    const previous = globalThis.fetch
    Reflect.deleteProperty(globalThis, 'fetch')

    try {
      await expect(
        precacheOCRAssets({ cacheStorage: new FakeCacheStorage() }),
      ).rejects.toMatchObject({
        name: 'OCRAssetCacheError',
        code: 'fetch_unavailable',
      })
    } finally {
      if (previous !== undefined) {
        Object.defineProperty(globalThis, 'fetch', { value: previous, configurable: true })
      }
    }
  })
})

describe('isOCRAssetCacheReady', () => {
  it('is false before the assets are cached', async () => {
    await expect(isOCRAssetCacheReady({ cacheStorage: new FakeCacheStorage() })).resolves.toBe(
      false,
    )
  })

  it('is false when Cache Storage is unavailable', async () => {
    const previous = globalThis.caches
    Reflect.deleteProperty(globalThis, 'caches')

    try {
      await expect(isOCRAssetCacheReady({})).resolves.toBe(false)
    } finally {
      if (previous !== undefined) {
        Object.defineProperty(globalThis, 'caches', { value: previous, configurable: true })
      }
    }
  })
})

describe('clearOCRAssetCache', () => {
  it('removes the populated cache', async () => {
    const cacheStorage = new FakeCacheStorage()
    await precacheOCRAssets({ cacheStorage, fetchImpl: okFetch() })

    await expect(clearOCRAssetCache({ cacheStorage })).resolves.toBe(true)
    await expect(isOCRAssetCacheReady({ cacheStorage })).resolves.toBe(false)
    await expect(clearOCRAssetCache({ cacheStorage })).resolves.toBe(false)
  })

  it('is a no-op when Cache Storage is unavailable', async () => {
    const previous = globalThis.caches
    Reflect.deleteProperty(globalThis, 'caches')

    try {
      await expect(clearOCRAssetCache({})).resolves.toBe(false)
    } finally {
      if (previous !== undefined) {
        Object.defineProperty(globalThis, 'caches', { value: previous, configurable: true })
      }
    }
  })
})
