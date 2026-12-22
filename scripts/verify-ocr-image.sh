#!/bin/sh
#
# Verifies that a built production image actually contains every OCR asset the
# selected application serves, before the image is published.
#
# A successful `npm run build` only proves that the `dist/` directory is
# complete on the build host; it does not prove that the assets survived the
# Docker build and are present in the assembled image. This check inspects the
# files inside the image itself, which is what nginx serves at runtime, so a
# broken copy step can never be published unnoticed.
#
# The image must also be the one that was asked for: the Medical Parser and the
# OCR Reader are two independent images built from the same context, so a
# verification that only looked at the shared OCR assets could not tell them
# apart. The check therefore also proves the SPA identity, requires the Medical
# Parser diagnostic detector probe only in the Medical Parser image, and rejects
# a foreign HTML entry point or the detector probe inside the OCR Reader image.
# The Medical Parser identity is its HTML entry point title; the OCR Reader
# identity is the stable `app-identity` meta marker plus the React `#root` mount
# point, so the check never depends on the changing SEO `<title>`.
#
# Usage:
#   sh scripts/verify-ocr-image.sh <image> [document-root]
#
# Environment:
#   OCR_IMAGE_APP            Application the image must contain. One of
#                            `medical-parser` or `ocr-reader`.
#                            Default: medical-parser (legacy behaviour).
#   OCR_IMAGE_DOCUMENT_ROOT  Document root inside the image.
#                            Default: /usr/share/nginx/html
#
# Exit codes:
#   0  every required asset is present and non-empty and the image is the
#      requested application;
#   1  at least one required asset is missing, or the image is not the
#      requested application;
#   2  the image argument is missing, or OCR_IMAGE_APP is unsupported.
#
# Diagnostics mention file names only. They never contain medical values.

set -eu

IMAGE="${1:-}"
DOCUMENT_ROOT="${2:-${OCR_IMAGE_DOCUMENT_ROOT:-/usr/share/nginx/html}}"
APP="${OCR_IMAGE_APP:-medical-parser}"

if [ -z "$IMAGE" ]; then
  echo "usage: verify-ocr-image.sh <image> [document-root]" >&2
  exit 2
fi

case "$APP" in
  medical-parser | ocr-reader) ;;
  *)
    echo "verify-ocr-image: unsupported OCR_IMAGE_APP \"$APP\"; expected medical-parser or ocr-reader" >&2
    exit 2
    ;;
esac

# Relative paths that must exist (and be non-empty) inside the image. They match
# the layout produced by `scripts/sync-ocr-assets.mjs` and consumed by the OCR
# engines (`packages/ocr-core/src/tesseractAssets.ts` and
# `packages/ocr-core/src/paddleOcrAssets.ts`), and stay in sync with
# `scripts/verify-ocr-assets.mjs`, which validates the same set on `dist/`.
# The runtime Nginx image has no Node.js, so this list is a plain POSIX shell
# list; `tests/infra/verify-ocr-image.test.ts` asserts it matches the shared
# asset manifest exactly.
REQUIRED_FILES='
index.html
tesseract/worker.min.js
tessdata/rus.traineddata.gz
tessdata/eng.traineddata.gz
paddleocr/ch_PP-OCRv5_det_mobile.onnx
paddleocr/eslav_PP-OCRv5_rec_mobile.onnx
paddleocr/ppocrv5_eslav_dict.txt
paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs
paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm
'

# The SPA identity markers that distinguish the two images. The Medical Parser
# entry point is titled "OCR Web Application"; the OCR Reader entry point
# carries the stable `app-identity` meta marker and the React `#root` mount
# point. The diagnostic probes are tooling-only entry points served on a
# loopback port by the diagnostic scenarios, so neither production image ships
# them; the Reader must not ship any other HTML entry point either.
MEDICAL_INDEX_TITLE='OCR Web Application'
# The Reader marker is matched as a single-tag regular expression so the value
# survives the quoting of the in-image shell without embedded double quotes.
READER_APP_IDENTITY='app-identity[^>]*ocr-reader'
ROOT_MOUNT='id=.root'
# Tooling-only diagnostic pages that must never appear in a production image.
TOOLING_PROBES='scripts/ocr-dump/recognition-probe.html scripts/ocr-dump/detector-probe.html'

# Static SEO resources the OCR Reader image must serve. They are produced by the
# Vite build from `apps/ocr-reader/public/` and are required for the indexable
# shell; the Medical Parser image does not ship them.
READER_STATIC_FILES='robots.txt sitemap.xml favicon.svg'

# The check runs inside the image so the files are inspected exactly as nginx
# will serve them. `sh` is available in the `nginx:alpine` base image. The
# Tesseract.js worker script is a single required file, while the WASM core is
# checked as "at least one variant present" because the installed package ships
# one file per CPU feature set.
docker run --rm --entrypoint sh "$IMAGE" -c '
  set -eu
  root="$1"
  app="$2"
  shift 2
  missing=0
  for rel in "$@"; do
    if [ ! -s "$root/$rel" ]; then
      echo "verify-ocr-image: missing $rel" >&2
      missing=1
    fi
  done
  core_found=0
  for core in "$root"/tesseract/core/*.wasm.js; do
    if [ -s "$core" ]; then
      core_found=1
    fi
  done
  if [ "$core_found" -ne 1 ]; then
    echo "verify-ocr-image: missing tesseract/core/tesseract-core*.wasm.js" >&2
    missing=1
  fi
  case "$app" in
    medical-parser)
      if ! grep -qF "<title>'"$MEDICAL_INDEX_TITLE"'</title>" "$root/index.html"; then
        echo "verify-ocr-image: index.html is not the Medical Parser entry point" >&2
        missing=1
      fi
      for rel in '"$TOOLING_PROBES"'; do
        if [ -e "$root/$rel" ]; then
          echo "verify-ocr-image: unexpected tooling probe $rel in Medical Parser image" >&2
          missing=1
        fi
      done
      ;;
    ocr-reader)
      if ! grep -qE "'"$READER_APP_IDENTITY"'" "$root/index.html"; then
        echo "verify-ocr-image: index.html is not the OCR Reader entry point" >&2
        missing=1
      fi
      if ! grep -qE "'"$ROOT_MOUNT"'" "$root/index.html"; then
        echo "verify-ocr-image: index.html is missing the React mount point" >&2
        missing=1
      fi
      for rel in '"$READER_STATIC_FILES"'; do
        if [ ! -s "$root/$rel" ]; then
          echo "verify-ocr-image: missing $rel" >&2
          missing=1
        fi
      done
      for rel in '"$TOOLING_PROBES"'; do
        if [ -e "$root/$rel" ]; then
          echo "verify-ocr-image: unexpected tooling probe $rel in OCR Reader image" >&2
          missing=1
        fi
      done
      for html in $(find "$root" -type f -name "*.html" 2>/dev/null || true); do
        if [ "$html" != "$root/index.html" ]; then
          echo "verify-ocr-image: unexpected HTML entry point in OCR Reader image: $html" >&2
          missing=1
        fi
      done
      ;;
  esac
  exit "$missing"
' sh "$DOCUMENT_ROOT" "$APP" $REQUIRED_FILES

echo "verify-ocr-image: all required OCR assets are present in $IMAGE ($APP)"
