import { posix } from 'node:path'

import * as ts from 'typescript'

/**
 * Application layers that the architecture graph distinguishes.
 *
 * The composition root and the detector-probe entry points share the `app`
 * layer, because they are allowed to wire every other layer together.
 */
export type Layer = 'app' | 'presentation' | 'application' | 'domain' | 'infrastructure' | 'shared'

/** A resolved location of a source unit: either an application layer or a package. */
export type LayerRef =
  | {
      readonly kind: 'layer'
      readonly layer: Layer
      /** Repository-relative directory of the application that owns the layer. */
      readonly app: string
    }
  | {
      readonly kind: 'package'
      readonly name: string
    }

/** A workspace package with its directory and its public `exports` map. */
export interface PackageInfo {
  /** Repository-relative POSIX directory of the package, for example `packages/ocr-core`. */
  readonly dir: string
  /** The `exports` map of the package manifest, keyed by subpath. */
  readonly exports: Readonly<Record<string, string>>
}

/** A single source unit handed to the graph checker. */
export interface SourceUnit {
  /** Repository-relative POSIX path. */
  readonly path: string
  /** Full source text. */
  readonly text: string
}

/** An application workspace the graph knows about. */
export interface AppWorkspace {
  /** Package name of the application workspace, for example `@confidentscan/ocr-reader`. */
  readonly name: string
  /** Repository-relative POSIX directory of the workspace, for example `apps/ocr-reader`. */
  readonly dir: string
}

/** The synthetic or real project the checker runs against. */
export interface ArchitectureProject {
  /**
   * Application workspaces the graph distinguishes.
   *
   * Every application owns its own sources, its own `@/` alias root and its own
   * layer graph, so an import that crosses from one application into another is
   * a boundary violation even though both files use the same layer names.
   */
  readonly apps: readonly AppWorkspace[]
  /** Workspace packages keyed by their package name. */
  readonly packages: Readonly<Record<string, PackageInfo>>
  /** Package names of every application workspace, for the neighbouring-app rule. */
  readonly appWorkspaceNames: readonly string[]
  /** Every source unit that participates in the graph. */
  readonly files: readonly SourceUnit[]
}

/** Form of an import edge, so a static and a lazy edge can be told apart. */
export type ImportForm = 'static' | 'dynamic' | 'export'

/** A single import, re-export or dynamic import edge of a source unit. */
export interface ImportEdge {
  /** The raw module specifier. */
  readonly specifier: string
  /** True for `import type` and `export type`. */
  readonly typeOnly: boolean
  /** The syntactic form the specifier was written in. */
  readonly form: ImportForm
}

/** A resolved edge target. */
export type EdgeTarget =
  | { readonly kind: 'file'; readonly repoPath: string }
  | {
      readonly kind: 'package'
      readonly name: string
      readonly subpath: string
      readonly isPublic: boolean
    }
  | { readonly kind: 'appPackage'; readonly name: string }

/** A boundary violation with a human-readable description. */
export interface Violation {
  /** Repository-relative path of the importing unit. */
  readonly from: string
  /** Raw specifier that produced the edge. */
  readonly specifier: string
  /** Why the edge is not allowed. */
  readonly reason: string
}

const LAYER_NAMES: readonly Layer[] = [
  'app',
  'presentation',
  'application',
  'domain',
  'infrastructure',
  'shared',
]

// Allowed directions of the layer graph. A layer may always depend on itself so
// legitimate same-layer dependencies are not flagged.
const LAYER_ALLOWED: Readonly<Record<Layer, ReadonlySet<Layer>>> = {
  app: new Set(['app', 'presentation', 'application', 'domain', 'infrastructure', 'shared']),
  presentation: new Set(['presentation', 'application', 'domain', 'shared']),
  application: new Set(['application', 'domain', 'shared']),
  domain: new Set(['domain', 'shared']),
  infrastructure: new Set(['infrastructure', 'application', 'domain', 'shared']),
  shared: new Set(['shared']),
}

// Allowed workspace-package dependencies between the neutral packages.
const PACKAGE_ALLOWED: Readonly<Record<string, ReadonlySet<string>>> = {
  '@confidentscan/image-processing': new Set(),
  '@confidentscan/ocr-core': new Set(['@confidentscan/image-processing']),
  '@confidentscan/text-layout': new Set(['@confidentscan/ocr-core']),
}

// Engine entry points that must never be reached statically from the neutral
// root, the layout package, the main-thread UI or the worker bootstrap.
const ENGINE_SUBPATHS: ReadonlySet<string> = new Set(['/tesseract', '/paddleocr'])

/** The engine entry points of the OCR core package, keyed by package name. */
export const OCR_CORE_ENGINE_SUBPATHS: ReadonlySet<string> = ENGINE_SUBPATHS

/** Whether a specifier points at one of the heavy OCR engine entry points. */
export const isEngineSubpath = (specifier: string): boolean =>
  specifier === '@confidentscan/ocr-core/tesseract' ||
  specifier === '@confidentscan/ocr-core/paddleocr'

/** Build the set of public specifiers of a package from its `exports` map. */
export const publicSpecifiers = (name: string, info: PackageInfo): ReadonlySet<string> =>
  new Set(
    Object.keys(info.exports).map((subpath) =>
      subpath === '.' ? name : `${name}${subpath.slice(1)}`,
    ),
  )

/**
 * Find the application workspace that owns a repository-relative path.
 *
 * Args:
 *   path: Repository-relative POSIX path of a source unit.
 *   project: Project whose application workspaces are searched.
 *
 * Returns:
 *   The owning workspace, or `undefined` when the path belongs to no app.
 */
export const findOwningApp = (
  path: string,
  project: Pick<ArchitectureProject, 'apps'>,
): AppWorkspace | undefined =>
  project.apps.find((app) => path === app.dir || path.startsWith(`${app.dir}/`))

/** Classify a repository-relative POSIX path into a layer or a package. */
export const classifyLayer = (
  path: string,
  project: Pick<ArchitectureProject, 'apps' | 'packages'>,
): LayerRef | null => {
  for (const app of project.apps) {
    const appSrc = `${app.dir}/src/`
    if (path.startsWith(appSrc)) {
      const rest = path.slice(appSrc.length)
      if (rest === 'main.tsx') {
        return { kind: 'layer', layer: 'app', app: app.dir }
      }
      const top = rest.split('/')[0] as Layer
      if (LAYER_NAMES.includes(top)) {
        return { kind: 'layer', layer: top, app: app.dir }
      }
      return { kind: 'layer', layer: 'app', app: app.dir }
    }
    if (path.startsWith(`${app.dir}/scripts/`)) {
      return { kind: 'layer', layer: 'app', app: app.dir }
    }
  }
  for (const [name, info] of Object.entries(project.packages)) {
    if (path.startsWith(`${info.dir}/src/`)) {
      return { kind: 'package', name }
    }
  }
  return null
}

/**
 * Extract every import, re-export and literal dynamic-import specifier.
 *
 * The TypeScript compiler parses the source, so a specifier mentioned inside a
 * comment or a string fixture is never mistaken for an import.
 */
export const extractImportEdges = (text: string): ImportEdge[] => {
  const sourceFile = ts.createSourceFile(
    'unit.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  )
  const edges: ImportEdge[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      edges.push({
        specifier: node.moduleSpecifier.text,
        typeOnly: node.importClause?.isTypeOnly ?? false,
        form: 'static',
      })
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      edges.push({
        specifier: node.moduleSpecifier.text,
        typeOnly: node.isTypeOnly,
        form: 'export',
      })
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const expression = node.moduleReference.expression
      if (expression !== undefined && ts.isStringLiteral(expression)) {
        edges.push({ specifier: expression.text, typeOnly: false, form: 'static' })
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments
      if (node.arguments.length === 1 && argument !== undefined && ts.isStringLiteral(argument)) {
        edges.push({ specifier: argument.text, typeOnly: false, form: 'dynamic' })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return edges
}

/** Resolve a specifier from a source unit to its real target. */
export const resolveEdgeTarget = (
  fromPath: string,
  specifier: string,
  project: Pick<ArchitectureProject, 'apps' | 'packages' | 'appWorkspaceNames'>,
): EdgeTarget | null => {
  if (specifier.startsWith('@/')) {
    // The application alias is rooted at the source directory of the application
    // that owns the importing file, so the alias never resolves across apps. A
    // package that writes the alias has no owning app; it is resolved against the
    // first app purely so the package-to-application rule can still report it.
    const owner = findOwningApp(fromPath, project) ?? project.apps[0]
    if (owner === undefined) {
      return null
    }
    // The `posix.join` normalisation keeps a `..` segment from escaping the alias.
    const repoPath = posix.normalize(posix.join(`${owner.dir}/src`, specifier.slice(2)))
    return { kind: 'file', repoPath }
  }
  if (specifier.startsWith('.')) {
    // A relative specifier is resolved against the real directory, so a `../`
    // chain that reaches another layer or package is classified correctly.
    const repoPath = posix.normalize(posix.join(posix.dirname(fromPath), specifier))
    return { kind: 'file', repoPath }
  }
  for (const [name, info] of Object.entries(project.packages)) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      const subpath = specifier === name ? '' : specifier.slice(name.length)
      return {
        kind: 'package',
        name,
        subpath,
        isPublic: publicSpecifiers(name, info).has(specifier),
      }
    }
  }
  for (const name of project.appWorkspaceNames) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      return { kind: 'appPackage', name }
    }
  }
  return null
}

/** Find every boundary violation of a project. */
export const findViolations = (project: ArchitectureProject): Violation[] => {
  const violations: Violation[] = []

  for (const file of project.files) {
    const from = classifyLayer(file.path, project)
    if (from === null) {
      continue
    }
    for (const edge of extractImportEdges(file.text)) {
      const target = resolveEdgeTarget(file.path, edge.specifier, project)
      if (target === null) {
        continue
      }
      const reason = violationReason(from, target, project)
      if (reason !== null) {
        violations.push({ from: file.path, specifier: edge.specifier, reason })
      }
    }
  }

  return violations
}

const violationReason = (
  from: LayerRef,
  target: EdgeTarget,
  project: ArchitectureProject,
): string | null => {
  if (target.kind === 'appPackage') {
    return `an application must not import the neighbouring workspace ${target.name}`
  }

  if (target.kind === 'package') {
    if (from.kind === 'package') {
      if (target.name === from.name) {
        return null
      }
      if (PACKAGE_ALLOWED[from.name]?.has(target.name) !== true) {
        return `package ${from.name} must not depend on ${target.name}`
      }
      if (
        from.name === '@confidentscan/text-layout' &&
        target.name === '@confidentscan/ocr-core' &&
        ENGINE_SUBPATHS.has(target.subpath)
      ) {
        return 'the layout package must not reach an OCR engine subpath'
      }
      if (!target.isPublic) {
        return `importing ${target.name} must use a public entry point`
      }
      return null
    }
    if (!target.isPublic) {
      return `importing ${target.name} must use a public entry point`
    }
    if (
      from.layer === 'domain' &&
      target.name === '@confidentscan/ocr-core' &&
      ENGINE_SUBPATHS.has(target.subpath)
    ) {
      return 'the domain layer must not reach a heavy OCR engine subpath'
    }
    return null
  }

  const to = classifyLayer(target.repoPath, project)
  if (to === null) {
    return null
  }
  if (to.kind === 'package') {
    if (from.kind === 'package' && to.name === from.name) {
      return null
    }
    return `a relative import must not reach into the package ${to.name}`
  }
  if (from.kind === 'package') {
    return `package ${from.name} must not import the application layer ${to.layer}`
  }
  if (from.app !== to.app) {
    return `an application must not import the neighbouring application ${to.app}`
  }
  if (!LAYER_ALLOWED[from.layer].has(to.layer)) {
    return `the ${from.layer} layer must not depend on the ${to.layer} layer`
  }
  return null
}

/** Resolve a specifier to an in-graph source unit, for cycle detection. */
const resolveToUnit = (
  fromPath: string,
  specifier: string,
  project: ArchitectureProject,
  units: ReadonlySet<string>,
): string | null => {
  const target = resolveEdgeTarget(fromPath, specifier, project)
  if (target === null || target.kind === 'appPackage') {
    return null
  }
  if (target.kind === 'package') {
    const info = project.packages[target.name]
    if (info === undefined) {
      return null
    }
    const relativeTarget = info.exports[target.subpath === '' ? '.' : target.subpath]
    if (relativeTarget === undefined) {
      return null
    }
    const repoPath = `${info.dir}/${relativeTarget.replace(/^\.\//, '')}`
    return units.has(repoPath) ? repoPath : null
  }
  const candidates = [
    target.repoPath,
    `${target.repoPath}.ts`,
    `${target.repoPath}.tsx`,
    `${target.repoPath}/index.ts`,
    `${target.repoPath}/index.tsx`,
  ]
  return candidates.find((candidate) => units.has(candidate)) ?? null
}

/** Find every import cycle of the resolved source graph. */
export const findImportCycles = (project: ArchitectureProject): string[][] => {
  const units = new Set(project.files.map((file) => file.path))
  const edges = new Map<string, string[]>()
  for (const file of project.files) {
    const targets: string[] = []
    for (const edge of extractImportEdges(file.text)) {
      const resolved = resolveToUnit(file.path, edge.specifier, project, units)
      if (resolved !== null) {
        targets.push(resolved)
      }
    }
    edges.set(file.path, targets)
  }

  const cycles: string[][] = []
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const stack: string[] = []

  const visit = (node: string): void => {
    if (visiting.has(node)) {
      const start = stack.indexOf(node)
      cycles.push([...stack.slice(start), node])
      return
    }
    if (visited.has(node)) {
      return
    }
    visiting.add(node)
    stack.push(node)
    for (const next of edges.get(node) ?? []) {
      visit(next)
    }
    stack.pop()
    visiting.delete(node)
    visited.add(node)
  }

  for (const file of project.files) {
    visit(file.path)
  }
  return cycles
}
