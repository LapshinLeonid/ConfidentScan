/** Absolute path of the repository root, derived from the module location. */
export declare const repositoryRoot: string

/** Fixed source, public and build output directories of an application target. */
export interface AppTarget {
  readonly sourceDir: string
  readonly publicDir: string
  readonly buildOutputDir: string
}

/** Named application targets a shared script can address. */
export declare const APP_TARGETS: Readonly<Record<'medical-parser' | 'ocr-reader', AppTarget>>

/** Application target used when no explicit selector is given. */
export declare const DEFAULT_APP: 'medical-parser'

/** Command-line flag that selects an application target. */
export declare const APP_SELECTOR_FLAG: '--app'

/** Result of {@link parseAppSelector}. */
export interface ParsedAppSelector {
  /** The validated target, or `undefined` when no selector was given. */
  readonly app: string | undefined
  /** Every non-selector argument, in order. */
  readonly rest: string[]
}

/**
 * Validate an application target name and return its fixed directory layout.
 *
 * Raises an `Error` for an unsupported target.
 */
export declare function resolveAppTarget(app: string): AppTarget

/**
 * Extract an explicit `--app <target>` selector from an argument list.
 *
 * Raises an `Error` for a missing, conflicting or unsupported target.
 */
export declare function parseAppSelector(argv: readonly string[]): ParsedAppSelector

/** Resolved repository layout for a single application target. */
export interface RepositoryPaths {
  /** The selected application target. */
  readonly app: string
  readonly repositoryRoot: string
  readonly sourceDir: string
  readonly publicDir: string
  readonly modelsDir: string
  readonly nodeModulesDir: string
  readonly buildOutputDir: string
  readonly paddleOcrDir: string
}

/**
 * Resolve the repository layout the root scripts operate on.
 *
 * An explicit directory override always wins over the target default. Raises an
 * `Error` when `options.app` is not a supported target.
 */
export declare function resolveRepositoryPaths(
  env?: Record<string, string | undefined>,
  options?: { readonly app?: string },
): RepositoryPaths
