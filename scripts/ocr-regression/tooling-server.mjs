// Loopback static server for the OCR tooling bundle.
//
// The recognition-probe page is a tooling-only entry point and is deliberately
// not part of the public production bundle. The diagnostic scenarios build it
// into a dedicated directory (`dist-ocr-tooling/`) and serve it from this
// server on a loopback address, so Playwright can reach the probe without the
// probe ever being published by the production web server.
//
// The server serves the tooling bundle locally and proxies the OCR runtime
// asset paths (Tesseract WASM and language data, PaddleOCR ONNX models and the
// ONNX Runtime Web WASM binaries) to the deployed application origin. The
// browser therefore only ever talks to this single origin — no cross-origin
// request is made — while the large model binaries stay in the deployed image
// and are never duplicated into the tooling bundle.

import { createReadStream, existsSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'

/**
 * Path prefixes whose requests are proxied to the deployed application origin.
 *
 * These are exactly the OCR runtime assets the probe's worker loads at runtime;
 * everything else (the probe page, its chunks and its worker bundle) is served
 * from the local tooling directory.
 */
export const PROXIED_ASSET_PREFIXES = Object.freeze(['/tesseract/', '/tessdata/', '/paddleocr/'])

/** Content types served for the local tooling files. */
const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
})

/** Resolve the content type for a file path, defaulting to octet-stream. */
function contentTypeFor(path) {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/** Whether a request path must be proxied to the deployed application origin. */
function isProxiedPath(pathname) {
  return PROXIED_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

/**
 * Resolve the on-disk path of a request inside the tooling directory.
 *
 * Returns `null` when the resolved path escapes the tooling directory, so a
 * crafted `..` segment can never read a file outside the bundle.
 */
function resolveLocalPath(rootDir, pathname) {
  const decoded = decodeURIComponent(pathname)
  const relativePath = decoded.replace(/^\/+/, '')
  const resolved = resolve(rootDir, normalize(relativePath))
  if (resolved !== rootDir && !resolved.startsWith(rootDir + sep)) {
    return null
  }
  return resolved
}

/** Proxy one request to the deployed application origin and stream the reply. */
function proxyRequest(proxyOrigin, req, res) {
  const base = new URL(proxyOrigin)
  const requestImpl = base.protocol === 'https:' ? httpsRequest : httpRequest
  const upstream = requestImpl(
    {
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: base.host },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    },
  )

  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    }
    res.end('tooling proxy error')
  })

  req.pipe(upstream)
}

/**
 * Start the tooling server on a loopback address.
 *
 * Args:
 *   options.dir: Absolute directory of the built tooling bundle.
 *   options.proxyOrigin: Base URL of the deployed application the OCR runtime
 *     assets are proxied to.
 *
 * Returns:
 *   An object with the base `url` of the server (with a trailing slash) and a
 *   `close` function that stops the server.
 *
 * Raises:
 *   Error: When the tooling directory does not exist.
 */
export async function startToolingServer({ dir, proxyOrigin }) {
  const rootDir = resolve(dir)
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`tooling bundle directory not found: '${rootDir}'`)
  }

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]

    if (isProxiedPath(pathname)) {
      proxyRequest(proxyOrigin, req, res)
      return
    }

    let localPath = resolveLocalPath(rootDir, pathname)
    if (localPath !== null && existsSync(localPath) && statSync(localPath).isDirectory()) {
      localPath = join(localPath, 'index.html')
    }

    if (localPath === null || !existsSync(localPath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }

    res.writeHead(200, { 'content-type': contentTypeFor(localPath) })
    createReadStream(localPath).pipe(res)
  })

  await new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen)
  })

  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0

  return {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose())
      }),
  }
}
