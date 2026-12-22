# ConfidentScan — Project Instructions

## Technology Stack

- Language: TypeScript. Runtime: Node.js. Package manager: npm.
- Testing: Vitest. Static analysis: TypeScript Compiler and ESLint.
  Formatting: Prettier.
- Use the runtime versions and dependency versions defined in the repository
  configuration.

## Environment Setup

- Reuse the existing Node.js environment.
- Run `npm ci` only if dependencies are missing and required for the task.
- Static code review does not require dependency installation or OCR assets.
- Use the existing `package-lock.json`.
- Do not update dependencies unless required by the task.
- Do not install Python or Python development tools unless the task explicitly
  involves Python-based utilities.

## Project Structure

The repository is an npm Workspaces monorepo with two application workspaces
(`apps/medical-parser`, `apps/ocr-reader`) and three shared neutral packages
(`packages/image-processing`, `packages/ocr-core`, `packages/text-layout`). Each
application owns an independent production build: the Medical Parser output
stays at the repository root `dist/` (transitional contract), the OCR Reader
builds into `apps/ocr-reader/dist/`. The single root `Dockerfile` builds both
applications as two independent images from one build context.

Follow the existing architectural boundaries and dependency directions. Reuse
existing components, types, utilities, and abstractions. Detailed structure,
package responsibilities, layer layout, build commands and deployment are
documented in `README.md`, `docs/development.md`, `docs/deployment.md`,
`apps/medical-parser/src/README.md` and `docs/`; do not restate them here.

## Architectural Constraints

- OCR and document processing must remain client-side.
- Do not introduce backend services or server-side processing.
- Do not transmit processed documents, images, or extracted
  medical data to external services.
- Keep identifiable medical data out of committed fixtures, telemetry,
  CI logs, routine regression artifacts, and pull request comments.
  Preserve the distinction between local user-requested diagnostic exports,
  the PHI-free `ocr-regression` workflow and the explicit manual `ocr-dump`
  workflow; do not broaden disclosure or trigger production diagnostics
  during routine review.
- Preserve existing public interfaces unless changes are
  explicitly required by the task.
- Keep OCR recognition, geometric layout analysis, document
  structure analysis, and field extraction responsibilities separate.
- Do not introduce unnecessary dependencies or architectural complexity.

## Coding Standards

- Use TypeScript strict typing.
- Avoid `any`, unsafe type assertions, and unnecessary
  non-null assertions.
- Follow existing naming and formatting conventions.
- Use English for source code comments and documentation.
- Document public APIs and non-obvious algorithmic decisions
  using existing TSDoc conventions.
- Avoid hardcoded values tied to specific OCR samples,
  document identifiers, or block identifiers.
- Prefer deterministic and reproducible behavior.

## Testing

- Use Vitest for automated tests.
- Follow existing test structure and conventions.
- Add focused regression tests for fixed defects.
- Cover positive, negative, and boundary scenarios as applicable.
- Use synthetic or anonymized medical data in test fixtures.
- Preserve existing regression fixtures and assertions.
- Do not add automated tests that check or validate documentation content
  (README files, Markdown documents under `docs/`, or documentation/example
  artifacts). Such tests are forbidden: test application behavior and
  configuration instead, never the wording or presence of documentation.

During implementation, run only tests covering the affected components, for
example:

```bash
# A single service or component test:
npx --no-install vitest run tests/application/services/TextLayoutAnalyzer.test.ts

# A cross-layer integration scenario:
npx --no-install vitest run tests/integration/uiProcessingFlow.test.tsx

# The monorepo structure and workspace configuration checks:
npx --no-install vitest run tests/infra/monorepo-structure.test.ts
```

Select the relevant test files according to the task.

Application commands are delegated from the root to the workspace, so run them
from the repository root. The root `build` stays the Medical Parser build and
never builds the Reader implicitly; each workspace also has its own typecheck
that covers only its own sources, the shared packages it imports and its own
Vite config, so a type error in one application cannot block the other:

```bash
npm run typecheck                                  # aggregate: root, both apps, node
npm run build                                      # Medical Parser into root dist/
npm run sync:ocr                                   # regenerate Medical Parser OCR resources
npm run dev --workspace @confidentscan/ocr-reader          # Reader Vite dev server (predev runs sync:ocr)
npm run build --workspace @confidentscan/ocr-reader        # typecheck + build into apps/ocr-reader/dist/
npm run typecheck --workspace @confidentscan/ocr-reader    # type-check only the Reader workspace
npm run sync:ocr --workspace @confidentscan/ocr-reader     # regenerate apps/ocr-reader/public/
```

Do not run `npm test` or unrestricted `vitest run`,
as these execute the full test suite.

## Developer Local Validation

- Run focused Vitest tests.
- Format modified files using Prettier.
- Use targeted lint checks when necessary.
- Fix issues identified in the affected components.

Do not run full-repository validation or coverage analysis. OCR asset
generation, production image builds and Docker verification are documented in
`docs/development.md` and `docs/deployment.md`; run them only when the task
requires it.

## Code Review

- Review the task requirements, current diff, unresolved previous findings,
  and available CI results for the reviewed revision. Read other code only
  when needed to investigate a concrete risk.
- Prioritize client-side data isolation, OCR coordinate and layout semantics,
  recognition retries and fallbacks, extraction and Excel export correctness,
  and meaningful regression coverage for changed behavior.
- Do not require dependencies, PaddleOCR assets, a build, lint, type
  checking, or a test run for static review. Run only a minimal
  targeted reproduction if necessary to confirm a suspected defect.
- On subsequent rounds, inspect changes since the previous review and
  verify all unresolved findings. Do not repeat unrelated checks.
- Publish actionable findings in the PR; do not modify repository files.
  Review approval is separate from CI status. Report unavailable or pending
  checks accurately without waiting for them.

## CI/CD Quality Gates

CI/CD is responsible for comprehensive validation, including:

- ESLint checks.
- Prettier checks.
- TypeScript type checking.
- Full Vitest test suite.
- Production build, Docker image and OCR asset verification according to CI.
- Test coverage analysis when configured.

Do not duplicate these checks locally.
Do not wait for CI/CD completion or poll its status.

Address CI/CD failures in subsequent fix iterations.
