import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  classifyLayer,
  extractImportEdges,
  findImportCycles,
  findViolations,
  isEngineSubpath,
  resolveEdgeTarget,
  type AppWorkspace,
  type ArchitectureProject,
  type PackageInfo,
  type SourceUnit,
} from '../helpers/architectureGraph.ts'
import { repoPath } from '../helpers/paths.ts'

const APP_DIR = 'apps/medical-parser'

interface Manifest {
  name?: string
  dependencies?: Record<string, string>
  exports?: Record<string, string>
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

/** Recursively collect the `.ts`/`.tsx` sources of a directory as graph units. */
const collectUnits = (dir: string, into: SourceUnit[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectUnits(full, into)
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      into.push({
        path: relative(repoPath(), full).split('\\').join('/'),
        text: readFileSync(full, 'utf8'),
      })
    }
  }
}

/** Build the real project from the repository sources and manifests. */
const readProject = (): ArchitectureProject => {
  const packages: Record<string, PackageInfo> = {}
  for (const entry of readdirSync(repoPath('packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const dir = `packages/${entry.name}`
    const manifest = readJson<Manifest>(repoPath(dir, 'package.json'))
    if (manifest.name !== undefined) {
      packages[manifest.name] = { dir, exports: manifest.exports ?? {} }
    }
  }

  const apps: AppWorkspace[] = []
  for (const entry of readdirSync(repoPath('apps'), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const dir = `apps/${entry.name}`
    const manifest = readJson<Manifest>(repoPath(dir, 'package.json'))
    if (manifest.name !== undefined) {
      apps.push({ name: manifest.name, dir })
    }
  }

  const files: SourceUnit[] = []
  for (const app of apps) {
    collectUnits(repoPath(app.dir, 'src'), files)
    // The app-owned `scripts/` directory is optional: the Medical Parser owns
    // the detector probe there, while the Reader has no app-level scripts.
    const scriptsDir = repoPath(app.dir, 'scripts')
    if (existsSync(scriptsDir)) {
      collectUnits(scriptsDir, files)
    }
  }
  for (const info of Object.values(packages)) {
    collectUnits(repoPath(info.dir, 'src'), files)
  }

  return { apps, packages, appWorkspaceNames: apps.map((app) => app.name), files }
}

const project = readProject()

describe('layer graph', () => {
  it('scans the application and package sources', () => {
    // Positive control: an empty scan would make every boundary assertion pass
    // vacuously, so the graph must actually contain the sources and edges.
    expect(project.files.length).toBeGreaterThan(50)
    const edges = project.files.flatMap((file) => extractImportEdges(file.text))
    expect(edges.length).toBeGreaterThan(100)
    // Both application workspaces must be scanned, not only the Medical Parser.
    for (const dir of ['apps/medical-parser', 'apps/ocr-reader']) {
      expect(
        project.files.some((file) => file.path.startsWith(`${dir}/`)),
        `${dir} sources must be scanned`,
      ).toBe(true)
    }
  })

  it('has no boundary violation', () => {
    expect(findViolations(project)).toEqual([])
  })

  it('has no import cycle between the packages and the layers', () => {
    expect(findImportCycles(project)).toEqual([])
  })
})

describe('workspace dependency consistency', () => {
  it('declares every workspace package a unit imports', () => {
    const workspaces = [
      ...project.apps.map((app) => ({
        dir: app.dir,
        files: project.files.filter((file) => file.path.startsWith(`${app.dir}/`)),
      })),
      ...Object.entries(project.packages).map(([name, info]) => ({
        dir: info.dir,
        files: project.files.filter((file) => file.path.startsWith(`${info.dir}/`)),
        name,
      })),
    ]

    for (const workspace of workspaces) {
      const manifest = readJson<Manifest>(repoPath(workspace.dir, 'package.json'))
      const declared = new Set(Object.keys(manifest.dependencies ?? {}))
      const imported = new Set<string>()
      for (const file of workspace.files) {
        for (const edge of extractImportEdges(file.text)) {
          for (const name of Object.keys(project.packages)) {
            if (edge.specifier === name || edge.specifier.startsWith(`${name}/`)) {
              imported.add(name)
            }
          }
        }
      }
      for (const name of imported) {
        expect(declared.has(name), `${workspace.dir} must declare ${name}`).toBe(true)
      }
    }
  })
})

describe('heavy engine lazy loading', () => {
  it('imports an engine subpath only from the matching application adapter', () => {
    const found = project.files.flatMap((file) =>
      extractImportEdges(file.text)
        .filter((edge) => edge.form !== 'dynamic' && isEngineSubpath(edge.specifier))
        .map((edge) => ({ file: file.path, specifier: edge.specifier })),
    )
    const unique = [
      ...new Map(found.map((edge) => [`${edge.file}::${edge.specifier}`, edge])).values(),
    ]
    unique.sort((left, right) => left.file.localeCompare(right.file))

    expect(unique).toEqual([
      {
        file: `${APP_DIR}/src/infrastructure/ocr/PaddleOcrEngine.ts`,
        specifier: '@confidentscan/ocr-core/paddleocr',
      },
      {
        file: `${APP_DIR}/src/infrastructure/ocr/TesseractEngine.ts`,
        specifier: '@confidentscan/ocr-core/tesseract',
      },
    ])
  })

  it('keeps the heavy engines out of the neutral root, layout and worker bootstrap', () => {
    const guarded = new Set([
      'packages/ocr-core/src/index.ts',
      'packages/text-layout/src/index.ts',
      `${APP_DIR}/src/main.tsx`,
      `${APP_DIR}/src/infrastructure/workers/ocr.worker.ts`,
      `${APP_DIR}/src/infrastructure/workers/ocrEngineFactories.ts`,
      'apps/ocr-reader/src/main.tsx',
      'apps/ocr-reader/src/infrastructure/workers/ocr.worker.ts',
      'apps/ocr-reader/src/infrastructure/workers/ocrEngineFactories.ts',
    ])

    for (const file of project.files) {
      if (!guarded.has(file.path)) {
        continue
      }
      for (const edge of extractImportEdges(file.text)) {
        expect(
          edge.form !== 'dynamic' && isEngineSubpath(edge.specifier),
          `${file.path} must not statically import ${edge.specifier}`,
        ).toBe(false)
      }
    }
  })
})

// ---------------------------------------------------------------------------
// The checker itself is verified on synthetic positive and negative examples so
// a broken rule cannot pass the repository scan silently.
// ---------------------------------------------------------------------------

const syntheticProject = (files: readonly SourceUnit[]): ArchitectureProject => ({
  apps: [
    { name: '@confidentscan/app', dir: 'apps/app' },
    { name: '@confidentscan/other', dir: 'apps/other' },
  ],
  packages: {
    '@confidentscan/ocr-core': {
      dir: 'packages/ocr-core',
      exports: {
        '.': './src/index.ts',
        './tesseract': './src/TesseractEngine.ts',
        './paddleocr': './src/PaddleOcrEngine.ts',
      },
    },
    '@confidentscan/image-processing': {
      dir: 'packages/image-processing',
      exports: { '.': './src/index.ts' },
    },
    '@confidentscan/text-layout': {
      dir: 'packages/text-layout',
      exports: { '.': './src/index.ts' },
    },
  },
  appWorkspaceNames: ['@confidentscan/app', '@confidentscan/other', '@confidentscan/neighbour'],
  files,
})

const unit = (path: string, text: string): SourceUnit => ({ path, text })

describe('architecture checker', () => {
  it('allows the composition root, the adapter-to-port edge and the public packages', () => {
    const allowed = syntheticProject([
      unit(
        'apps/app/src/app/composition/root.ts',
        "import { engine } from '@/infrastructure/ocr/engine.ts'",
      ),
      unit(
        'apps/app/src/infrastructure/ocr/adapter.ts',
        "import type { Port } from '@/application/ports/port.ts'",
      ),
      unit(
        'apps/app/src/infrastructure/ocr/adapter.ts',
        "import { TesseractEngine } from '@confidentscan/ocr-core/tesseract'",
      ),
      unit(
        'apps/app/src/domain/model.ts',
        "import { type TextBlock } from '@confidentscan/ocr-core'",
      ),
      unit(
        'apps/app/src/domain/model.ts',
        "import { preprocessImageForOCR } from '@confidentscan/image-processing'",
      ),
      unit('packages/ocr-core/src/index.ts', "export { isTextBounds } from './TextBounds.ts'"),
      unit(
        'packages/ocr-core/src/asset.ts',
        "import { raster } from '@confidentscan/image-processing'",
      ),
      unit(
        'packages/text-layout/src/index.ts',
        "import { orderLines } from '@confidentscan/ocr-core'",
      ),
    ])

    expect(findViolations(allowed)).toEqual([])
  })

  it('rejects a forbidden layer direction in every import form', () => {
    const forbidden = syntheticProject([
      unit('apps/app/src/application/service.ts', "import { x } from '@/infrastructure/ocr/x.ts'"),
      unit('apps/app/src/application/service.ts', "import '@/infrastructure/ocr/x.ts'"),
      unit(
        'apps/app/src/application/service.ts',
        "export type { X } from '@/infrastructure/ocr/x.ts'",
      ),
      unit('apps/app/src/application/service.ts', "const m = import('@/infrastructure/ocr/x.ts')"),
      unit('apps/app/src/domain/model.ts', "import { x } from '@/app/composition/root.ts'"),
      unit('apps/app/src/domain/model.ts', "import { x } from '@/presentation/page.tsx'"),
    ])

    const reasons = findViolations(forbidden).map((violation) => violation.reason)
    expect(reasons).toHaveLength(6)
    for (const reason of reasons) {
      expect(reason).toMatch(/must not depend/)
    }
  })

  it('normalises a relative specifier so `../` cannot bypass a rule', () => {
    const nested = syntheticProject([
      unit(
        'apps/app/src/domain/ocr/deep/model.ts',
        "import { x } from '../../../infrastructure/ocr/x.ts'",
      ),
    ])

    const violations = findViolations(nested)
    expect(violations).toHaveLength(1)
    expect(violations[0]?.reason).toContain(
      'domain layer must not depend on the infrastructure layer',
    )
  })

  it('rejects a package that reaches into the application, even type-only', () => {
    const leaking = syntheticProject([
      unit(
        'packages/ocr-core/src/index.ts',
        "import type { Document } from '@/domain/document.ts'",
      ),
      unit(
        'packages/ocr-core/src/index.ts',
        "import type { Document } from '../../../apps/app/src/domain/document.ts'",
      ),
      unit('packages/ocr-core/src/index.ts', "import type { Document } from '@confidentscan/app'"),
    ])

    const reasons = findViolations(leaking).map((violation) => violation.reason)
    expect(reasons).toHaveLength(3)
    expect(
      reasons.filter((reason) => reason.includes('must not import the application')),
    ).toHaveLength(2)
    expect(reasons.some((reason) => reason.includes('neighbouring workspace'))).toBe(true)
  })

  it('rejects a non-public package subpath and a package-to-package edge that is not allowed', () => {
    // The internal subpath is assembled at runtime so the source text of this
    // suite is not itself mistaken for an import of the package internals by
    // the sibling consumer-boundary checks.
    const internalSubpath = ['@confidentscan/ocr-core', 'src/index.ts'].join('/')
    const bypass = syntheticProject([
      unit('apps/app/src/domain/model.ts', `import { x } from '${internalSubpath}'`),
      unit('packages/image-processing/src/index.ts', "import { x } from '@confidentscan/ocr-core'"),
      unit('packages/ocr-core/src/index.ts', "import { x } from '@confidentscan/text-layout'"),
      unit(
        'packages/text-layout/src/index.ts',
        "import { x } from '@confidentscan/ocr-core/tesseract'",
      ),
      unit('apps/app/src/domain/model.ts', "import { x } from '@confidentscan/ocr-core/paddleocr'"),
    ])

    const reasons = findViolations(bypass).map((violation) => violation.reason)
    expect(reasons).toContain('importing @confidentscan/ocr-core must use a public entry point')
    expect(reasons).toContain(
      'package @confidentscan/image-processing must not depend on @confidentscan/ocr-core',
    )
    expect(reasons).toContain(
      'package @confidentscan/ocr-core must not depend on @confidentscan/text-layout',
    )
    expect(reasons).toContain('the layout package must not reach an OCR engine subpath')
    expect(reasons).toContain('the domain layer must not reach a heavy OCR engine subpath')
  })

  it('rejects a package that imports another package through a non-public subpath', () => {
    // Assembled at runtime so the source text of this suite is not itself
    // mistaken for an import of the package internals by the sibling
    // consumer-boundary checks.
    const internalSubpath = ['@confidentscan/ocr-core', 'src/OCRDocument.ts'].join('/')
    const bypass = syntheticProject([
      unit('packages/text-layout/src/index.ts', `import { x } from '${internalSubpath}'`),
    ])

    expect(findViolations(bypass)).toEqual([
      {
        from: 'packages/text-layout/src/index.ts',
        specifier: internalSubpath,
        reason: 'importing @confidentscan/ocr-core must use a public entry point',
      },
    ])
  })

  it('ignores specifiers that only appear in a comment or a string fixture', () => {
    const fixtures = syntheticProject([
      unit(
        'apps/app/src/application/service.ts',
        [
          "// import { x } from '@/infrastructure/ocr/x.ts'",
          'const sample = "import { y } from \'@/infrastructure/ocr/y.ts\'"',
          'export const value = 1',
        ].join('\n'),
      ),
    ])

    expect(findViolations(fixtures)).toEqual([])
  })

  it('classifies the layers, the alias and the relative targets', () => {
    const synthetic = syntheticProject([])
    expect(classifyLayer('apps/app/src/main.tsx', synthetic)).toEqual({
      kind: 'layer',
      layer: 'app',
      app: 'apps/app',
    })
    expect(classifyLayer('apps/app/src/domain/model.ts', synthetic)).toEqual({
      kind: 'layer',
      layer: 'domain',
      app: 'apps/app',
    })
    expect(classifyLayer('apps/app/scripts/probe.ts', synthetic)).toEqual({
      kind: 'layer',
      layer: 'app',
      app: 'apps/app',
    })

    expect(
      resolveEdgeTarget('apps/app/src/domain/model.ts', '@/application/x.ts', synthetic),
    ).toEqual({
      kind: 'file',
      repoPath: 'apps/app/src/application/x.ts',
    })
    expect(
      resolveEdgeTarget('apps/app/src/domain/model.ts', '../application/x.ts', synthetic),
    ).toEqual({
      kind: 'file',
      repoPath: 'apps/app/src/application/x.ts',
    })
    expect(
      resolveEdgeTarget('apps/app/src/domain/model.ts', '@confidentscan/ocr-core', synthetic),
    ).toEqual({
      kind: 'package',
      name: '@confidentscan/ocr-core',
      subpath: '',
      isPublic: true,
    })
    expect(
      resolveEdgeTarget(
        'apps/app/src/domain/model.ts',
        '@confidentscan/ocr-core/src/index.ts',
        synthetic,
      ),
    ).toEqual({
      kind: 'package',
      name: '@confidentscan/ocr-core',
      subpath: '/src/index.ts',
      isPublic: false,
    })
  })

  it('resolves the application alias against the owning app, never across apps', () => {
    const synthetic = syntheticProject([])
    expect(
      resolveEdgeTarget('apps/app/src/domain/model.ts', '@/application/x.ts', synthetic),
    ).toEqual({ kind: 'file', repoPath: 'apps/app/src/application/x.ts' })
    // The same specifier from the other workspace stays inside that workspace,
    // so the two applications never share one global alias root.
    expect(
      resolveEdgeTarget('apps/other/src/domain/model.ts', '@/application/x.ts', synthetic),
    ).toEqual({ kind: 'file', repoPath: 'apps/other/src/application/x.ts' })
  })

  it('rejects a cross-app import in both directions, including relative and re-export bypass', () => {
    const crossApp = syntheticProject([
      // Relative bypass in both directions.
      unit(
        'apps/app/src/domain/model.ts',
        "import { x } from '../../../other/src/domain/model.ts'",
      ),
      unit(
        'apps/other/src/domain/model.ts',
        "import { x } from '../../../app/src/domain/model.ts'",
      ),
      // Neighbouring workspace import (and re-export) in both directions.
      unit('apps/app/src/app/barrel.ts', "export { x } from '@confidentscan/other'"),
      unit('apps/other/src/app/barrel.ts', "import { x } from '@confidentscan/app'"),
    ])

    const reasons = findViolations(crossApp).map((violation) => violation.reason)
    expect(reasons).toHaveLength(4)
    expect(reasons.filter((reason) => reason.includes('neighbouring application'))).toHaveLength(2)
    expect(reasons.filter((reason) => reason.includes('neighbouring workspace'))).toHaveLength(2)
    expect(reasons.some((reason) => reason.includes('apps/other'))).toBe(true)
    expect(reasons.some((reason) => reason.includes('apps/app'))).toBe(true)
  })
})
