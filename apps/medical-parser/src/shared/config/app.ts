/**
 * Application metadata resolved at build time.
 *
 * The values in this module are the single source of truth for the identity of
 * the running bundle. They are deliberately kept in configuration so the same
 * value can be reused by any reporting surface without duplicating the lookup.
 */

/**
 * Version of the running application bundle.
 *
 * Fixed at build time from `VITE_APP_VERSION`; when the variable is not
 * provided the development fallback is used.
 */
export const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? '0.0.0-dev'

/**
 * Commit (or build identifier) of the running application bundle.
 *
 * Fixed at build time from `VITE_APP_COMMIT`; when the variable is not
 * provided the development fallback is used. The value complements
 * {@link APP_VERSION}: the version comes from a release tag and can lag behind
 * the working tree, so the commit identifies the exact revision a bundle was
 * built from.
 */
export const APP_COMMIT = import.meta.env.VITE_APP_COMMIT ?? 'unknown'
