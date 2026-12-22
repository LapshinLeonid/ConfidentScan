import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const smokeScript = join(repoRoot, 'scripts/smoke-check.sh')

// curl stub: reports configurable HTTP codes and times per endpoint and writes
// a configurable body to the file passed via `-o`. It emulates the parts of
// curl that smoke-check.sh relies on without touching the network.
const CURL_STUB = `#!/bin/sh
out=""
prev=""
url=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  case "$arg" in http*) url="$arg" ;; esac
  prev="$arg"
done
case "$url" in
  */healthz)
    [ -n "$out" ] && printf '%s' "\${FAKE_HEALTHZ_BODY:-ok}" > "$out"
    printf '%s %s' "\${FAKE_HEALTHZ_CODE:-200}" "\${FAKE_HEALTHZ_TIME:-0.012}"
    ;;
  */robots.txt|*/sitemap.xml)
    printf '%s %s' "\${FAKE_SEO_CODE:-200}" "\${FAKE_SEO_TIME:-0.008}"
    ;;
  */does-not-exist)
    printf '%s %s' "\${FAKE_NOTFOUND_CODE:-404}" "\${FAKE_NOTFOUND_TIME:-0.009}"
    ;;
  *paddleocr*)
    printf '%s %s' "\${FAKE_ASSET_CODE:-200}" "\${FAKE_ASSET_TIME:-0.01}"
    ;;
  *)
    [ -n "$out" ] && printf '%s' "\${FAKE_INDEX_BODY:-<title>OCR Web Application</title><div id=\\"root\\"></div>}" > "$out"
    printf '%s %s' "\${FAKE_INDEX_CODE:-200}" "\${FAKE_INDEX_TIME:-0.045}"
    ;;
esac
exit 0
`

interface Sandbox {
  root: string
  binDir: string
}

const sandboxes: string[] = []

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'smoke-check-'))
  sandboxes.push(root)
  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const curlPath = join(binDir, 'curl')
  writeFileSync(curlPath, CURL_STUB)
  chmodSync(curlPath, 0o755)
  const nodePath = join(binDir, 'node')
  writeFileSync(nodePath, '#!/bin/sh\nexit "${FAKE_NODE_CODE:-0}"\n')
  chmodSync(nodePath, 0o755)
  return { root, binDir }
}

const run = (sb: Sandbox, extra: Record<string, string> = {}) =>
  spawnSync('sh', [smokeScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${sb.binDir}:${process.env.PATH}`,
      APP_URL: 'https://ocr.example.com',
      ...extra,
    },
  })

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/smoke-check.sh', () => {
  it('passes and logs the status, time and version on a healthy app', () => {
    const sb = makeSandbox()
    const result = run(sb, { IMAGE_TAG: 'v1.2.3' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('healthz status=200 time=0.012s version=v1.2.3')
    expect(result.stdout).toContain('index status=200 time=0.045s version=v1.2.3')
    expect(result.stdout).toContain('smoke check passed app=medical version=v1.2.3')
  })

  it('ignores a trailing slash in APP_URL', () => {
    const sb = makeSandbox()
    const result = run(sb, { APP_URL: 'https://ocr.example.com/' })
    expect(result.status).toBe(0)
  })

  it('logs the commit tag when IMAGE_TAG is empty', () => {
    const sb = makeSandbox()
    const result = run(sb, { IMAGE_TAG: '', SOURCECRAFT_COMMIT_SHORT_SHA: 'abc1234' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('smoke check passed app=medical version=sha-abc1234')
  })

  it('falls back to "unknown" when no version information is available', () => {
    const sb = makeSandbox()
    const result = run(sb, { IMAGE_TAG: '', SOURCECRAFT_COMMIT_SHORT_SHA: '' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('smoke check passed app=medical version=unknown')
  })

  it('fails when /healthz does not return 200', () => {
    const sb = makeSandbox()
    const result = run(sb, { FAKE_HEALTHZ_CODE: '503' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/healthz returned HTTP 503')
  })

  it('fails when / does not return 200', () => {
    const sb = makeSandbox()
    const result = run(sb, { FAKE_INDEX_CODE: '502' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/ returned HTTP 502')
  })

  it('fails when / returns 200 but the application HTML shell is missing', () => {
    const sb = makeSandbox()
    const result = run(sb, { FAKE_INDEX_BODY: '<html><body>proxy error</body></html>' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('did not return the application HTML shell')
  })

  it('fails when / serves another application (wrong title)', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      FAKE_INDEX_BODY: '<title>OCR Reader</title><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("did not return the 'medical' application title")
  })

  it('accepts the reader application identity under the reader profile', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" /><div id="root"></div>',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('smoke check passed app=reader')
  })

  it('rejects the medical identity under the reader profile', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<title>OCR Web Application</title><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("did not return the 'reader' application identity")
  })

  it('names the medical application when the reader URL serves it', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<title>OCR Web Application</title><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("the URL serves the 'medical' application")
  })

  it('names the reader application when the medical URL serves it', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" /><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("did not return the 'medical' application title")
    expect(result.stderr).toContain("the URL serves the 'reader' application")
  })

  it('requires the stable identity marker for a new reader image', () => {
    const sb = makeSandbox()
    // The legacy shell carries no marker, so a normal (non-rollback) check of a
    // new image must not accept it.
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<title>OCR Reader</title><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("did not return the 'reader' application identity")
  })

  it('names an outdated Reader build when the legacy shell is served', () => {
    const sb = makeSandbox()
    // The legacy Reader shell (a build that predates the `app-identity` marker)
    // serves the SPA shell and the React mount point but no marker, so the
    // failure must point at the stale image instead of a misdirected vhost.
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<title>OCR Reader</title><div id="root"></div>',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('outdated Reader build')
    expect(result.stderr).toContain('release-ocr-reader')
    expect(result.stderr).not.toContain("the URL serves the 'medical' application")
  })

  it('accepts the legacy reader title during a rollback smoke check', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      SMOKE_READER_ALLOW_LEGACY_TITLE: '1',
      FAKE_INDEX_BODY: '<title>OCR Reader</title><div id="root"></div>',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('smoke check passed app=reader')
  })

  it('honours an explicit SMOKE_EXPECT_TITLE override for the reader profile', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      SMOKE_EXPECT_TITLE: '<title>OCR Reader</title>',
      FAKE_INDEX_BODY: '<title>OCR Reader</title><div id="root"></div>',
    })
    expect(result.status).toBe(0)
  })

  it('rejects a reader shell without the React mount point', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" />',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('did not return the application HTML shell')
  })

  it('rejects an unknown application profile', () => {
    const sb = makeSandbox()
    const result = run(sb, { DEPLOY_APP: 'bogus' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('invalid DEPLOY_APP')
  })

  it('verifies the PaddleOCR runtime assets are served over HTTP', () => {
    const sb = makeSandbox()
    const result = run(sb)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'asset paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs status=200',
    )
    expect(result.stdout).toContain(
      'asset paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm status=200',
    )
  })

  it('fails when a PaddleOCR runtime asset returns 404', () => {
    const sb = makeSandbox()
    const result = run(sb, { FAKE_ASSET_CODE: '404' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '/paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs returned HTTP 404',
    )
  })

  it('verifies the reader SEO files and the 404 contract under the reader profile', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" /><div id="root"></div>',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('seo robots.txt status=200')
    expect(result.stdout).toContain('seo sitemap.xml status=200')
    expect(result.stdout).toContain('not-found does-not-exist status=404')
    expect(result.stdout).toContain('smoke check passed app=reader')
  })

  it('does not run the reader-only checks under the medical profile', () => {
    const sb = makeSandbox()
    const result = run(sb)
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('seo robots.txt')
    expect(result.stdout).not.toContain('not-found does-not-exist')
  })

  it('fails when a reader SEO file is not served', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" /><div id="root"></div>',
      FAKE_SEO_CODE: '404',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/robots.txt returned HTTP 404')
  })

  it('fails when an unknown reader route does not return 404', () => {
    const sb = makeSandbox()
    const result = run(sb, {
      DEPLOY_APP: 'reader',
      FAKE_INDEX_BODY: '<meta name="app-identity" content="ocr-reader" /><div id="root"></div>',
      FAKE_NOTFOUND_CODE: '200',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/does-not-exist returned HTTP 200, expected 404')
  })

  it('requires APP_URL', () => {
    const sb = makeSandbox()
    const result = run(sb, { APP_URL: '' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('APP_URL is required')
  })

  it('fails with a clear message when curl is unavailable', () => {
    const sb = makeSandbox()
    const result = spawnSync('/bin/sh', [smokeScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: sb.root,
        APP_URL: 'https://ocr.example.com',
      },
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('curl is required')
  })

  it('runs the functional smoke test when SMOKE_FUNCTIONAL is enabled', () => {
    const sb = makeSandbox()
    const result = run(sb, { SMOKE_FUNCTIONAL: '1', IMAGE_TAG: 'v1.2.3' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('functional smoke passed app=medical version=v1.2.3')
  })

  it('fails the deploy when the functional smoke test fails', () => {
    const sb = makeSandbox()
    const result = run(sb, { SMOKE_FUNCTIONAL: '1', FAKE_NODE_CODE: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('functional smoke test failed app=medical')
  })

  it('does not run the functional smoke test by default', () => {
    const sb = makeSandbox()
    const result = run(sb)
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('functional smoke')
  })
})
