/** Path prefixes whose requests are proxied to the deployed application origin. */
export declare const PROXIED_ASSET_PREFIXES: readonly string[]

/** A started tooling server. */
export interface ToolingServer {
  /** Base URL of the server, with a trailing slash. */
  readonly url: string

  /** Stop the server. */
  close(): Promise<void>
}

/** Options of {@link startToolingServer}. */
export interface StartToolingServerOptions {
  /** Absolute directory of the built tooling bundle. */
  readonly dir: string

  /** Base URL of the deployed application the OCR assets are proxied to. */
  readonly proxyOrigin: string
}

/**
 * Start the tooling server on a loopback address.
 *
 * Raises:
 *   Error: When the tooling directory does not exist.
 */
export declare function startToolingServer(
  options: StartToolingServerOptions,
): Promise<ToolingServer>
