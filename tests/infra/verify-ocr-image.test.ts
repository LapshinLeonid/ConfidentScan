import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'
import {
  PADDLE_OCR_MODELS_RELATIVE_DIR,
  PADDLE_OCR_MODEL_FILES,
  PADDLE_OCR_RUNTIME_FILES,
  PADDLE_OCR_RUNTIME_RELATIVE_DIR,
} from '../../scripts/ocr-asset-manifest.mjs'

const verifyImageScript = join(repoRoot, 'scripts', 'verify-ocr-image.sh')
const verifyImageHttpScript = join(repoRoot, 'scripts', 'verify-ocr-image-http.sh')
const verifyAssetsScript = join(repoRoot, 'scripts', 'verify-ocr-assets.mjs')

/** Default document root the production image serves from. */
const IMAGE_DOCUMENT_ROOT = '/usr/share/nginx/html'

/**
 * Tooling-only diagnostic probes served on a loopback port by the diagnostic
 * scenarios. Neither production image may ship them.
 */
const DETECTOR_PROBE = 'scripts/ocr-dump/detector-probe.html'
const RECOGNITION_PROBE = 'scripts/ocr-dump/recognition-probe.html'

/** SPA entry point title that identifies the Medical Parser image. */
const MEDICAL_INDEX_TITLE = 'OCR Web Application'

/** Stable identity marker and mount point of the OCR Reader entry point. */
const READER_APP_IDENTITY = 'name="app-identity" content="ocr-reader"'
const READER_ROOT_MOUNT = 'id="root"'

/** Static SEO resources the OCR Reader image must serve. */
const READER_STATIC_FILES = ['robots.txt', 'sitemap.xml', 'favicon.svg'] as const

type App = 'medical-parser' | 'ocr-reader'

/** PaddleOCR assets that must be present inside the production image. */
const PADDLE_OCR_FILES = [
  ...PADDLE_OCR_MODEL_FILES.map((name) => `${PADDLE_OCR_MODELS_RELATIVE_DIR}/${name}`),
  ...PADDLE_OCR_RUNTIME_FILES.map((name) => `${PADDLE_OCR_RUNTIME_RELATIVE_DIR}/${name}`),
]

/**
 * Minimal fake `docker` used by the tests.
 *
 * The production script inspects the image through
 * `docker run --rm --entrypoint sh <image> -c <check> sh <root> <app> <files...>`.
 * The fake executes the same in-image check against a local directory tree that
 * stands in for the image filesystem, so the script's logic can be exercised
 * without a Docker daemon. The document root is resolved relative to the fake
 * image root so a custom document root can be tested as well.
 */
const FAKE_DOCKER = `#!/bin/sh
set -eu
while [ "$1" != "-c" ]; do shift; done
shift
script="$1"; shift
[ "\${1:-}" = "sh" ] && shift
docroot="$1"; shift
app="$1"; shift
exec sh -c "$script" sh "$FAKE_IMAGE_ROOT$docroot" "$app" "$@"
`

/** Write the fake `docker` into a temp directory and return a PATH for it. */
const fakeDockerPath = (): string => {
  const binDir = mkdtempSync(join(tmpdir(), 'fake-docker-'))
  writeFileSync(join(binDir, 'docker'), FAKE_DOCKER, { mode: 0o755 })
  return `${binDir}:${process.env.PATH ?? ''}`
}

/** Run the image verification against a directory pretending to be the image. */
const runVerifyImage = (
  imageRoot: string,
  options: { app?: App; documentRoot?: string; args?: string[] } = {},
): { status: number; stdout: string; stderr: string } => {
  const args = options.args ?? ['example/image:tag']
  if (options.documentRoot) {
    args.push(options.documentRoot)
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: fakeDockerPath(),
    FAKE_IMAGE_ROOT: imageRoot,
  }
  if (options.app) {
    env.OCR_IMAGE_APP = options.app
  }

  try {
    const stdout = execFileSync('sh', [verifyImageScript, ...args], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    }
  }
}

/** Write a file (creating parent directories) with the given content. */
const writeFile = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/**
 * Write the files an image of `app` must contain into `root`.
 *
 * `omit` removes individual OCR assets to exercise the negative cases,
 * `documentRoot` relocates the tree to test a non-default document root, and
 * `extraFiles` adds foreign HTML entry points.
 */
const writeImageAssets = (
  root: string,
  app: App,
  options: { omit?: readonly string[]; documentRoot?: string; extraFiles?: readonly string[] } = {},
): void => {
  const documentRoot = options.documentRoot ?? IMAGE_DOCUMENT_ROOT
  const base = join(root, documentRoot)
  const omit = new Set(options.omit ?? [])

  if (app === 'medical-parser') {
    writeFile(
      join(base, 'index.html'),
      `<!doctype html><html><head><title>${MEDICAL_INDEX_TITLE}</title></head>` +
        '<body><div id="root"></div></body></html>',
    )
  } else {
    writeFile(
      join(base, 'index.html'),
      '<!doctype html><html><head>' +
        `<meta ${READER_APP_IDENTITY} />` +
        `</head><body><div ${READER_ROOT_MOUNT}></div></body></html>`,
    )
    for (const file of READER_STATIC_FILES) {
      if (omit.has(file)) {
        continue
      }
      writeFile(join(base, file), 'seo asset')
    }
  }

  const ocrFiles = [
    'tesseract/worker.min.js',
    'tessdata/rus.traineddata.gz',
    'tessdata/eng.traineddata.gz',
    'tesseract/core/tesseract-core.wasm.js',
    ...PADDLE_OCR_FILES,
  ]
  for (const file of ocrFiles) {
    if (omit.has(file)) {
      continue
    }
    writeFile(join(base, file), 'asset')
  }
  for (const file of options.extraFiles ?? []) {
    writeFile(join(base, file), '<!doctype html><title>Extra</title>')
  }
}

describe('scripts/verify-ocr-image.sh', () => {
  it('passes when a Medical Parser image contains every required asset', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')

    const result = runVerifyImage(root)

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('all required OCR assets are present')
    expect(result.stdout).toContain('(medical-parser)')
  })

  it('passes when an OCR Reader image contains every required asset', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('all required OCR assets are present')
    expect(result.stdout).toContain('(ocr-reader)')
  })

  it('passes for a custom document root', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { documentRoot: '/srv/www' })

    const result = runVerifyImage(root, { app: 'ocr-reader', documentRoot: '/srv/www' })

    expect(result.status).toBe(0)
  })

  it('fails when the ONNX Runtime JSEP glue script is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs'],
    })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs')
  })

  it('fails when the ONNX Runtime JSEP WASM binary is empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm'],
    })
    // An empty file is as unusable as a missing one.
    writeFile(
      join(root, IMAGE_DOCUMENT_ROOT, 'paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm'),
      '',
    )

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm')
  })

  it('fails when the detector ONNX model is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/ch_PP-OCRv5_det_mobile.onnx'],
    })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/ch_PP-OCRv5_det_mobile.onnx')
  })

  it('fails when the recognizer ONNX model is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/eslav_PP-OCRv5_rec_mobile.onnx'],
    })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/eslav_PP-OCRv5_rec_mobile.onnx')
  })

  it('fails when the recognition dictionary is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/ppocrv5_eslav_dict.txt'],
    })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/ppocrv5_eslav_dict.txt')
  })

  it('fails when the Tesseract.js WASM core is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', { omit: ['tesseract/core/tesseract-core.wasm.js'] })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract-core*.wasm.js')
  })

  it('fails when the Tesseract.js worker script is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', { omit: ['tesseract/worker.min.js'] })

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract/worker.min.js')
  })

  it('rejects the Medical Parser image when it ships a tooling-only probe', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')
    // The probes are tooling-only entry points; publishing them from the
    // production image is a regression.
    writeFile(join(root, IMAGE_DOCUMENT_ROOT, DETECTOR_PROBE), '<!doctype html>')

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(DETECTOR_PROBE)
    expect(result.stderr).toContain('unexpected tooling probe')
  })

  it('rejects the OCR Reader image when it carries a tooling-only probe', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')
    writeFile(join(root, IMAGE_DOCUMENT_ROOT, RECOGNITION_PROBE), '<!doctype html>')

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unexpected tooling probe')
  })

  it('rejects the OCR Reader image when it carries a foreign HTML entry point', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { extraFiles: ['extra/page.html'] })

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unexpected HTML entry point')
  })

  it('rejects the OCR Reader image when the inherited nginx 50x.html survives', () => {
    // The nginx base image ships its own 50x.html; the Dockerfile clears the
    // default document root so it never reaches the runtime, and the check must
    // catch it if that copy step ever regresses.
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { extraFiles: ['50x.html'] })

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unexpected HTML entry point')
    expect(result.stderr).toContain('50x.html')
  })

  it('rejects the OCR Reader image when the Medical Parser target is requested', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')

    const result = runVerifyImage(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not the Medical Parser entry point')
  })

  it('rejects the Medical Parser image when the OCR Reader target is requested', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not the OCR Reader entry point')
  })

  it('rejects the OCR Reader image when the stable identity marker is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')
    // A shell with the mount point but no `app-identity` marker is not a Reader.
    writeFile(
      join(root, IMAGE_DOCUMENT_ROOT, 'index.html'),
      '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    )

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not the OCR Reader entry point')
  })

  it('rejects the OCR Reader image when the React mount point is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')
    writeFile(
      join(root, IMAGE_DOCUMENT_ROOT, 'index.html'),
      `<!doctype html><html><head><meta ${READER_APP_IDENTITY} /></head><body></body></html>`,
    )

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing the React mount point')
  })

  it('rejects the OCR Reader image when a static SEO resource is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { omit: ['robots.txt'] })

    const result = runVerifyImage(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing robots.txt')
  })

  it('exits with a usage error when the image argument is missing', () => {
    const result = runVerifyImage(mkdtempSync(join(tmpdir(), 'image-root-')), { args: [] })

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('usage: verify-ocr-image.sh')
  })

  it('exits with a usage error for an unsupported OCR_IMAGE_APP', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')

    const result = runVerifyImage(root, { app: 'bogus' as App })

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('unsupported OCR_IMAGE_APP')
  })

  it('keeps the PaddleOCR file list in sync with the shared asset manifest', () => {
    const imageScript = readFileSync(verifyImageScript, 'utf8')
    const assetsScript = readFileSync(verifyAssetsScript, 'utf8')

    const paddlePathsIn = (source: string): string[] =>
      [...source.matchAll(/paddleocr\/[A-Za-z0-9._/-]+/g)].map((match) => match[0]).sort()

    // The shell verifier spells out the paths literally; the JS verifier builds
    // them from the shared manifest, so the shell list must match that manifest.
    expect(paddlePathsIn(imageScript)).toEqual([...PADDLE_OCR_FILES].sort())
    expect(assetsScript).toContain('ocr-asset-manifest.mjs')
    for (const file of PADDLE_OCR_FILES) {
      expect(imageScript).toContain(file)
    }
  })

  it('checks the OCR Reader static SEO resources in the image', () => {
    const imageScript = readFileSync(verifyImageScript, 'utf8')

    for (const file of READER_STATIC_FILES) {
      expect(imageScript).toContain(file)
    }
  })
})

/**
 * Minimal fake `docker` for the HTTP verification script.
 *
 * The script starts the app container detached, runs the checks in a throwaway
 * container that shares the app container's network namespace, and removes the
 * app container afterwards. The fake ignores the detached start, executes the
 * check script for the throwaway invocation, and treats `rm -f` as a no-op, so
 * the script's orchestration and assertions can be exercised without a Docker
 * daemon.
 */
const FAKE_DOCKER_HTTP = `#!/bin/sh
set -eu
cmd="$1"; shift
case "$cmd" in
  run)
    detached=0
    script=""
    after=0
    rest=""
    while [ $# -gt 0 ]; do
      if [ "$after" = 1 ]; then rest="$rest $(printf '%s' "$1")"; shift; continue; fi
      case "$1" in
        -d) detached=1; shift;;
        --rm) shift;;
        --name|--network|--entrypoint) shift; shift;;
        -c) shift; script="$1"; after=1; shift;;
        *) shift;;
      esac
    done
    if [ "$detached" = 1 ]; then exit 0; fi
    exec sh -c "$script" $rest
    ;;
  *) exit 0;;
esac
`

/**
 * Minimal fake `wget` standing in for busybox wget inside the container. It
 * maps the request path to a file under `FAKE_HTTP_ROOT` and reports the status
 * and Content-Type the real nginx configuration produces, so the HTTP
 * verification logic can be exercised without a Docker daemon.
 */
const FAKE_WGET = `#!/bin/sh
url=""
show=0
for arg in "$@"; do
  case "$arg" in
    http*) url="$arg";;
    -S) show=1;;
  esac
done
path="\${url#http://127.0.0.1}"
root="\${FAKE_HTTP_ROOT:?}"
case "$path" in
  /healthz) line="HTTP/1.1 200 OK"; ct="text/plain"; extra="Cache-Control: no-store";;
  *)
    file="$root$path"
    [ "$path" = "/" ] && file="$root/index.html"
    if [ -s "$file" ]; then
      line="HTTP/1.1 200 OK"; extra=""
      case "$path" in
        *.onnx) ct="application/octet-stream";;
        *.txt) ct="text/plain";;
        *.mjs) ct="text/javascript";;
        *.wasm) ct="application/wasm";;
        *.gz) ct="application/gzip";;
        *.js) ct="text/javascript";;
        *.xml) ct="application/xml";;
        *.html|/) ct="text/html";;
        *) ct="application/octet-stream";;
      esac
    else
      line="HTTP/1.1 404 Not Found"; ct="text/html"; extra=""
    fi
    ;;
esac
if [ "$show" = 1 ]; then
  echo "  $line" >&2
  echo "  Content-Type: $ct" >&2
  [ -n "$extra" ] && echo "  $extra" >&2
fi
[ "$line" = "HTTP/1.1 200 OK" ]
`

/** Write the fake `docker` and `wget` into a temp directory and return a PATH. */
const fakeDockerHttpPath = (): string => {
  const binDir = mkdtempSync(join(tmpdir(), 'fake-docker-http-'))
  writeFileSync(join(binDir, 'docker'), FAKE_DOCKER_HTTP, { mode: 0o755 })
  writeFileSync(join(binDir, 'wget'), FAKE_WGET, { mode: 0o755 })
  return `${binDir}:${process.env.PATH ?? ''}`
}

/** Run the HTTP image verification against a directory pretending to be the image. */
const runVerifyImageHttp = (
  imageRoot: string,
  options: { app?: App; args?: string[] } = {},
): { status: number; stdout: string; stderr: string } => {
  const args = options.args ?? ['example/image:tag']
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: fakeDockerHttpPath(),
    FAKE_HTTP_ROOT: join(imageRoot, IMAGE_DOCUMENT_ROOT),
  }
  if (options.app) {
    env.OCR_IMAGE_APP = options.app
  }

  try {
    const stdout = execFileSync('sh', [verifyImageHttpScript, ...args], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    }
  }
}

describe('scripts/verify-ocr-image-http.sh', () => {
  it('passes when the Medical Parser image serves every endpoint', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')

    const result = runVerifyImageHttp(root, { app: 'medical-parser' })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('with the expected MIME types')
    expect(result.stdout).toContain('medical-parser)')
  })

  it('passes when the OCR Reader image serves every endpoint', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader')

    const result = runVerifyImageHttp(root, { app: 'ocr-reader' })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('ocr-reader)')
  })

  it('fails when a representative OCR asset is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser', {
      omit: ['paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm'],
    })

    const result = runVerifyImageHttp(root)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('ort-wasm-simd-threaded.jsep.wasm')
    expect(result.stderr).toContain('returned HTTP 404')
  })

  it('fails when the Tesseract worker script is not served', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { omit: ['tesseract/worker.min.js'] })

    const result = runVerifyImageHttp(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract/worker.min.js')
  })

  it('fails when the OCR Reader image does not serve robots.txt', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { omit: ['robots.txt'] })

    const result = runVerifyImageHttp(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/robots.txt')
    expect(result.stderr).toContain('returned HTTP 404')
  })

  it('fails when the OCR Reader image does not serve sitemap.xml', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { omit: ['sitemap.xml'] })

    const result = runVerifyImageHttp(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/sitemap.xml')
    expect(result.stderr).toContain('returned HTTP 404')
  })

  it('fails when an unknown OCR Reader route returns the SPA shell', () => {
    // The fake wget serves any file that exists, so an extra file at the probe
    // path stands in for a config that rewrites unknown paths to index.html.
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'ocr-reader', { extraFiles: ['does-not-exist'] })

    const result = runVerifyImageHttp(root, { app: 'ocr-reader' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('/does-not-exist')
    expect(result.stderr).toContain('returned HTTP 200, expected 404')
  })

  it('exits with a usage error when the image argument is missing', () => {
    const result = runVerifyImageHttp(mkdtempSync(join(tmpdir(), 'image-root-')), { args: [] })

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('usage: verify-ocr-image-http.sh')
  })

  it('exits with a usage error for an unsupported OCR_IMAGE_APP', () => {
    const root = mkdtempSync(join(tmpdir(), 'image-root-'))
    writeImageAssets(root, 'medical-parser')

    const result = runVerifyImageHttp(root, { app: 'bogus' as App })

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('unsupported OCR_IMAGE_APP')
  })
})
