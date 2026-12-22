/**
 * Application metadata resolved at build time.
 *
 * Mirrors the Medical Parser configuration so the same build arguments
 * (`VITE_APP_VERSION`, `VITE_APP_COMMIT`) identify both products.
 */

/** Version of the running bundle, fixed at build time from `VITE_APP_VERSION`. */
export const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? '0.0.0-dev'

/** Commit of the running bundle, fixed at build time from `VITE_APP_COMMIT`. */
export const APP_COMMIT = import.meta.env.VITE_APP_COMMIT ?? 'unknown'
