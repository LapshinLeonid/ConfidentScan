/**
 * Generation of unique identifiers for reader batch entries.
 *
 * The module prefers the platform UUID generator and degrades gracefully when
 * it is unavailable, so that accepting a batch keeps working in older browser
 * environments.
 */

/**
 * Create a unique identifier.
 *
 * Uses `crypto.randomUUID` when the environment provides it. Otherwise a
 * random UUID-v4-shaped string is assembled from `crypto.getRandomValues`, and
 * as a last resort from `Math.random`. The fallback is not cryptographically
 * strong, but it is unique enough to distinguish entries within one session and
 * keeps the identifier format stable.
 *
 * Returns:
 *   A non-empty unique identifier string.
 */
export function createUniqueId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }

  return fallbackUniqueId(cryptoApi)
}

/** Build a UUID-v4-shaped identifier without relying on `crypto.randomUUID`. */
function fallbackUniqueId(cryptoApi: Crypto | undefined): string {
  const bytes = new Uint8Array(16)
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }

  // Stamp the version (4) and variant bits so the value looks like a UUID.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
