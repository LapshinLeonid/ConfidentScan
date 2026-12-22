import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Absolute path to the repository root.
 *
 * The test suite lives in the repository-level `tests/` directory, which the
 * monorepo migration leaves in place, so the repository root is resolved
 * relative to this helper and never depends on the current working directory.
 */
export const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * Absolute path to the application (Vite) root.
 *
 * The application is a self-contained Vite workspace: its `index.html`, its
 * `public/` directory, its Vite configuration and the browser entry points of
 * the detector probe all live in `apps/medical-parser`. Only the build output
 * stays at the repository root.
 *
 * There is deliberately no fallback to a legacy location: tests resolve the
 * current application files, never a stale copy.
 */
export const appRoot = resolve(repoRoot, 'apps', 'medical-parser')

/** Resolve a path relative to the repository root. */
export const repoPath = (...segments: readonly string[]): string => join(repoRoot, ...segments)

/** Resolve a path relative to the medical application package root. */
export const appPath = (...segments: readonly string[]): string => join(appRoot, ...segments)

/** Read a UTF-8 file relative to the repository root. */
export const readRepoFile = (path: string): string => readFileSync(repoPath(path), 'utf8')

/** Read a UTF-8 file relative to the medical application package root. */
export const readAppFile = (path: string): string => readFileSync(appPath(path), 'utf8')
