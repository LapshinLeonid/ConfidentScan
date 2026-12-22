# syntax=docker/dockerfile:1

# Base images are pinned by digest so that builds are reproducible.
# Bump the digests deliberately when upgrading Node.js or Nginx.
ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ARG NGINX_IMAGE=nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae

FROM ${NODE_IMAGE} AS build

WORKDIR /app

# The root manifest, the single root lock file and every workspace manifest
# are required before `npm ci` so that npm can resolve the workspace layout
# without any per-workspace lock file. Add new workspace manifests here as
# workspaces are introduced.
COPY package.json package-lock.json ./
COPY apps/medical-parser/package.json apps/medical-parser/package.json
COPY apps/ocr-reader/package.json apps/ocr-reader/package.json
COPY packages/image-processing/package.json packages/image-processing/package.json
COPY packages/ocr-core/package.json packages/ocr-core/package.json
COPY packages/text-layout/package.json packages/text-layout/package.json
RUN npm ci --no-audit --no-fund

COPY . .

# Injected by CI from the release tag or commit. Vite picks the value up at
# build time and inlines it into the bundle as import.meta.env.VITE_APP_VERSION.
# Declared after `npm ci` so that changing the version does not invalidate the
# dependency installation layer.
ARG VITE_APP_VERSION=0.0.0-dev
ENV VITE_APP_VERSION=${VITE_APP_VERSION}

# Commit the image is built from, injected by CI from the triggering revision.
# Vite inlines it into the bundle as import.meta.env.VITE_APP_COMMIT so a
# diagnostic report can name the exact code it was produced by, which the
# release-tag-derived version alone cannot. Declared after `npm ci` so that
# changing the commit does not invalidate the dependency installation layer.
ARG VITE_APP_COMMIT=unknown
ENV VITE_APP_COMMIT=${VITE_APP_COMMIT}

# The PaddleOCR models are large binaries and are not committed. They are
# prepared with `npm run convert:paddleocr` into `models/paddleocr/` and must be
# present in the build context before a production image is built (the
# conversion needs network access to the pinned model host, which the build
# sandbox does not have). The `ci` and `release` workflows prepare the models
# with the `paddleocr-models` cube before this build runs.
#
# The flag defaults to 1 so a production image can never be built without the
# PaddleOCR assets: a missing model, dictionary or WASM runtime file fails the
# build instead of shipping the PaddleOCR engine without its assets. Local
# builds that intentionally omit the engine can pass
# `--build-arg OCR_ASSETS_REQUIRE_PADDLEOCR=0`.
ARG OCR_ASSETS_REQUIRE_PADDLEOCR=1
ENV OCR_ASSETS_REQUIRE_PADDLEOCR=${OCR_ASSETS_REQUIRE_PADDLEOCR}

# The `build` stage above is the shared dependency and source stage: both
# applications install dependencies once from the single root lock file and
# share the copied source tree. The two application builds branch from it into
# independent stages so neither branch depends on the other's build output and
# `docker build --target <app>` only builds the branch it needs.
#
# Both branches run their own workspace build and verify their own dist. Each
# fails the build if the SPA entry point is missing, if a required OCR asset is
# absent from the bundle, or if the bundle pulls OCR runtime assets from an
# external CDN instead of serving them itself.

# Medical Parser branch. Its output stays at the repository root `dist/`.
FROM build AS medical-build
RUN npm run build \
    && test -s dist/index.html \
    && npm run verify:ocr-assets \
    && if grep -RilE '//(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|raw\.githubusercontent\.com)' dist; then \
        echo 'ERROR: production bundle references an external CDN' >&2; \
        exit 1; \
    fi

# OCR Reader branch. Its output stays inside the workspace at
# `apps/ocr-reader/dist/`, so the branch never touches the Medical Parser root
# `dist/` and vice versa.
FROM build AS ocr-reader-build
RUN npm run build --workspace @confidentscan/ocr-reader \
    && test -s apps/ocr-reader/dist/index.html \
    && npm run verify:ocr-assets --workspace @confidentscan/ocr-reader \
    && if grep -RilE '//(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|raw\.githubusercontent\.com)' apps/ocr-reader/dist; then \
        echo 'ERROR: production bundle references an external CDN' >&2; \
        exit 1; \
    fi

# OCR Reader production image. It copies only the Reader's own build output, so
# the image never contains the Medical Parser bundle or the detector probe. It
# is declared before `production` so the legacy `docker build .` (no `--target`)
# still builds the Medical Parser as the last stage.
FROM ${NGINX_IMAGE} AS confidentscan-production

# The nginx base image ships a default document root (its own index.html and
# 50x.html). Clear it before copying so the Reader image contains only the
# Reader's own files and no inherited foreign HTML entry point.
RUN rm -rf /usr/share/nginx/html

# The Reader uses its own Nginx config: unknown paths and missing resources
# must return a real HTTP 404 instead of the SPA shell, which the Medical
# Parser config (nginx.conf) still serves.
COPY nginx.ocr-reader.conf /etc/nginx/conf.d/default.conf
COPY --from=ocr-reader-build /app/apps/ocr-reader/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q --spider http://127.0.0.1/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]

# Medical Parser production image. It stays the last stage so a `docker build .`
# without an explicit `--target` keeps producing the Medical Parser, preserving
# the existing deploy, compose and release contract. It copies only the root
# `dist/` and therefore never contains the Reader bundle.
FROM ${NGINX_IMAGE} AS production

# Clear the nginx base image's default document root (its own index.html and
# 50x.html) so the image contains only the Medical Parser bundle.
RUN rm -rf /usr/share/nginx/html

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=medical-build /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q --spider http://127.0.0.1/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]
