import { createHash } from 'node:crypto'
import {
  type CapabilityRegistry,
  installedEntryExports,
  installedEntryHandlers,
  installedEntryWrappers,
  installedFiles,
  MIDDLEWARE_PATH,
  renderMiddlewareRegistry,
} from './capabilities.js'
import {
  HANDLERS_PATH,
  handlersFile,
  hasEntryHandlers,
  WORKERS_ENTRY_PATH,
  workersEntryFile,
} from './entry-handlers-templates.js'
import { type Manifest, moduleNamePattern } from './manifest.js'
import { hasProtectedResource } from './openapi-templates.js'
import {
  ownedUseCases,
  type ResourceConfig,
  renderResourceFiles,
  resourceNames,
} from './render-resource.js'

export const REGISTRY_PATH = 'src/modules.generated.ts'

export { moduleNamePattern }

export const eventKey = (event: string) => (/^[A-Za-z_$][\w$]*$/.test(event) ? event : `'${event}'`)

export const reservedIdentifiers: ReadonlySet<string> = new Set([
  'constructor',
  'prototype',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'let',
  'static',
  'await',
  'implements',
  'interface',
  'package',
  'private',
  'protected',
  'public',
])

export const reservedTypeNames: ReadonlySet<string> = new Set(
  [
    'Record',
    'Partial',
    'Required',
    'Readonly',
    'Pick',
    'Omit',
    'Promise',
    'Array',
    'Map',
    'Set',
    'WeakMap',
    'WeakSet',
    'Date',
    'Error',
    'Object',
    'String',
    'Number',
    'Boolean',
    'Function',
    'Symbol',
    'BigInt',
    'RegExp',
    'JSON',
    'Math',
    'Response',
    'Request',
    'URL',
    'Headers',
    'Hono',
    'AppEnv',
    'Draft',
  ].map((name) => name.toLowerCase()),
)

export function hashContents(contents: string): string {
  return `sha256:${createHash('sha256').update(contents).digest('hex')}`
}

export function toPascalCase(name: string): string {
  return name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

export const LINE_WIDTH = 100

export const moduleFilePath = (name: string) => `src/modules/${name}/${name}.module.ts`

export const controllerFilePath = (module: string) =>
  `src/modules/${module}/adapters/inbound/${module}.controller.ts`

export const controllerImportLine = (name: string) =>
  `import { create${toPascalCase(name)}Controller } from './adapters/inbound/${name}.controller'`

export const hasController = (entry: ModuleEntry, name: string) => entry.controllers.includes(name)

export const controllerRouteExpression = (name: string) =>
  `.route('/', create${toPascalCase(name)}Controller(() => ({})))`

function renderModuleFile(name: string, wired: boolean): string {
  const pascal = toPascalCase(name)
  if (!wired) {
    return `import { Hono } from 'hono'
import type { AppEnv } from '../../env'

export function create${pascal}Module() {
  return new Hono<AppEnv>()
}
`
  }
  return `import { Hono } from 'hono'
import type { AppEnv } from '../../env'
${controllerImportLine(name)}

export function create${pascal}Module() {
  return new Hono<AppEnv>().route(
    '/',
    create${pascal}Controller(() => ({})),
  )
}
`
}

function renderControllerSignature(pascal: string): string {
  const inline = `export function create${pascal}Controller(_resolve: (env: AppEnv['Bindings']) => ${pascal}Services)`
  if (inline.length + 2 <= LINE_WIDTH) return inline
  return `export function create${pascal}Controller(\n  _resolve: (env: AppEnv['Bindings']) => ${pascal}Services,\n)`
}

function renderControllerFile(name: string): string {
  const pascal = toPascalCase(name)
  return `import { Hono } from 'hono'
import type { AppEnv } from '../../../../env'

export type ${pascal}Services = Record<string, never>

${renderControllerSignature(pascal)} {
  return new Hono<AppEnv>()
}
`
}

export const portFilePath = (module: string, name: string) =>
  `src/modules/${module}/domain/ports/${name}.port.ts`

export const useCaseFilePath = (module: string, name: string) =>
  `src/modules/${module}/application/use-cases/${name}.use-case.ts`

export const adapterFilePath = (module: string, name: string) =>
  `src/modules/${module}/adapters/outbound/${name}.adapter.ts`

export const toCamelCase = (name: string) => {
  const pascal = toPascalCase(name)
  return pascal.charAt(0).toLowerCase() + pascal.slice(1)
}

function renderPortFile(name: string): string {
  return `export type ${toPascalCase(name)} = Record<string, never>
`
}

function renderUseCaseFile(name: string, uses: string[]): string {
  const pascal = toPascalCase(name)
  if (uses.length === 0) {
    return `export function create${pascal}() {
  return {
    execute: async () => {},
  }
}

export type ${pascal} = ReturnType<typeof create${pascal}>
`
  }
  const imports = [...uses]
    .sort()
    .map((port) => `import type { ${toPascalCase(port)} } from '../../domain/ports/${port}.port'\n`)
  const fields = uses.map((port) => `  ${toCamelCase(port)}: ${toPascalCase(port)}\n`)
  return `${imports.join('')}
export type ${pascal}Deps = {
${fields.join('')}}

export function create${pascal}(_deps: ${pascal}Deps) {
  return {
    execute: async () => {},
  }
}

export type ${pascal} = ReturnType<typeof create${pascal}>
`
}

const CRUD_STUB = `
    create: async (input) => ({ id: '', ...input }),
    update: async () => undefined,
    remove: async () => false,`

function renderAdapterFile(
  name: string,
  port: string | null,
  stubbed: boolean,
  crud = false,
): string {
  const pascal = toPascalCase(name)
  if (stubbed) {
    return `import type { ${toPascalCase(port as string)} } from '../../domain/ports/${port}.port'

export function create${pascal}(): ${toPascalCase(port as string)} {
  return {
    list: async () => [],
    getById: async () => undefined,${crud ? CRUD_STUB : ''}
  }
}
`
  }
  if (port === null) {
    return `export function create${pascal}() {
  return {}
}
`
  }
  return `import type { ${toPascalCase(port)} } from '../../domain/ports/${port}.port'

export function create${pascal}(): ${toPascalCase(port)} {
  return {}
}
`
}

export function renderRegistry(manifest: Manifest): string {
  const names = Object.keys(manifest.modules)
  const imports = [...names]
    .sort()
    .map(
      (name) =>
        `import { create${toPascalCase(name)}Module } from './modules/${name}/${name}.module'\n`,
    )
  if (manifest.capabilities.openapi)
    return renderOpenApiRegistry(names, imports, hasProtectedResource(manifest))
  return `import { Hono } from 'hono'
import type { AppEnv } from './env'
${imports.join('')}
${renderRegistryExpression(names)}
`
}

function renderOpenApiRegistry(names: string[], imports: string[], guarded: boolean): string {
  const chain = [
    ...names.map((name) => renderRoute(name, '  ')),
    "  .doc('/openapi.json', openApiDocument)",
    "  .get('/docs', docsHandler)",
  ]
  return `import { OpenAPIHono } from '@hono/zod-openapi'
import type { AppEnv } from './env'
${imports.join('')}import { ${guarded ? 'bearerScheme, ' : ''}docsHandler, openApiDocument } from './openapi.generated'

${
  guarded
    ? `const app = new OpenAPIHono<AppEnv>()
app.openAPIRegistry.registerComponent('securitySchemes', 'bearer', bearerScheme)

export const modules = app`
    : 'export const modules = new OpenAPIHono<AppEnv>()'
}
${chain.join('\n')}
`
}

function renderRoute(name: string, indent: string): string {
  const pascal = toPascalCase(name)
  const line = `${indent}.route('/${name}', create${pascal}Module())`
  if (line.length <= LINE_WIDTH) return line
  return `${indent}.route(\n${indent}  '/${name}',\n${indent}  create${pascal}Module(),\n${indent})`
}

function renderRegistryExpression(names: string[]): string {
  const head = 'export const modules = new Hono<AppEnv>()'
  if (names.length === 0) return head
  if (names.length <= 2) {
    const inline = `${head}${names.map((name) => renderRoute(name, '')).join('')}`
    if (!inline.includes('\n') && inline.length <= LINE_WIDTH) return inline
  }
  if (names.length === 1) return `${head}${renderRoute(names[0] as string, '')}`
  return `${head}\n${names.map((name) => renderRoute(name, '  ')).join('\n')}`
}

export function renderManifestFiles(
  manifest: Manifest,
  registry?: CapabilityRegistry,
): Record<string, string> {
  const files: Record<string, string> = {}
  for (const [module, entry] of Object.entries(manifest.modules)) {
    const owned = entry.resource
      ? resourceNames(module, entry.resource, manifest.capabilities.db?.provider)
      : undefined
    if (entry.resource) Object.assign(files, renderResourceFiles(manifest, module))
    else files[moduleFilePath(module)] = renderModuleFile(module, hasController(entry, module))
    if (hasController(entry, module) && !entry.resource) {
      files[controllerFilePath(module)] = renderControllerFile(module)
    }
    for (const port of entry.ports) {
      if (port !== owned?.port) files[portFilePath(module, port)] = renderPortFile(port)
    }
    for (const useCase of entry.useCases) {
      if (owned && entry.resource && ownedUseCases(owned, entry.resource).includes(useCase.name)) {
        continue
      }
      files[useCaseFilePath(module, useCase.name)] = renderUseCaseFile(useCase.name, useCase.uses)
    }
    for (const adapter of entry.adapters) {
      if (adapter.name === owned?.adapter) continue
      const stubbed = owned !== undefined && adapter.port === owned.port
      files[adapterFilePath(module, adapter.name)] = renderAdapterFile(
        adapter.name,
        adapter.port,
        stubbed,
        entry.resource?.crud,
      )
    }
  }
  files[REGISTRY_PATH] = renderRegistry(manifest)
  files[MIDDLEWARE_PATH] = renderMiddlewareRegistry(manifest, registry)
  Object.assign(files, installedFiles(manifest, registry))
  if (hasEntryHandlers(manifest)) {
    const exports = installedEntryExports(manifest, registry)
    files[HANDLERS_PATH] = handlersFile(
      installedEntryHandlers(manifest, registry),
      installedEntryWrappers(manifest, registry),
      exports,
    )
    files[WORKERS_ENTRY_PATH] = workersEntryFile(exports.length > 0)
  }
  return files
}

const union = <T>(base: T[], extra: T[], key: (item: T) => string) => [
  ...base,
  ...extra.filter((item) => !base.some((existing) => key(existing) === key(item))),
]

export function addResource(manifest: Manifest, name: string, resource: ResourceConfig): Manifest {
  const n = resourceNames(name, resource, manifest.capabilities.db?.provider)
  const existing = Object.hasOwn(manifest.modules, name) ? manifest.modules[name] : undefined
  const ownedAdapters = ['in-memory', 'drizzle', 'prisma'].map((prefix) => `${prefix}-${n.port}`)
  const own = {
    controllers: [name],
    useCases: ownedUseCases(n, resource).map((useCase) => ({ name: useCase, uses: [n.port] })),
    ports: [n.port],
    adapters: [{ name: n.adapter, port: n.port }],
  }
  const entry = {
    entity: resource.entity,
    controllers: union(own.controllers, existing?.controllers ?? [], (item) => item),
    useCases: union(own.useCases, existing?.useCases ?? [], (item) => item.name),
    ports: union(own.ports, existing?.ports ?? [], (item) => item),
    adapters: union(
      own.adapters,
      (existing?.adapters ?? []).filter((item) => !ownedAdapters.includes(item.name)),
      (item) => item.name,
    ),
    resource,
  }
  return { ...manifest, modules: { ...manifest.modules, [name]: entry } }
}

export function addModule(manifest: Manifest, name: string): Manifest {
  if (Object.hasOwn(manifest.modules, name)) return manifest
  return {
    ...manifest,
    modules: {
      ...manifest.modules,
      [name]: {
        entity: toPascalCase(name),
        controllers: [],
        useCases: [],
        ports: [],
        adapters: [],
      },
    },
  }
}

export type ModuleEntry = Manifest['modules'][string]

export function addController(manifest: Manifest, module: string): Manifest {
  const entry = manifest.modules[module]
  if (!entry || hasController(entry, module)) return manifest
  return {
    ...manifest,
    modules: {
      ...manifest.modules,
      [module]: { ...entry, controllers: [...entry.controllers, module] },
    },
  }
}

export type BuildingBlock =
  | { kind: 'port'; module: string; name: string }
  | { kind: 'use-case'; module: string; name: string; uses: string[] }
  | { kind: 'adapter'; module: string; name: string; port: string | null }

export function addBuildingBlock(
  manifest: Manifest,
  entry: ModuleEntry,
  block: BuildingBlock,
): Manifest {
  const next = appendBlock(entry, block)
  return { ...manifest, modules: { ...manifest.modules, [block.module]: next } }
}

function appendBlock(entry: ModuleEntry, block: BuildingBlock): ModuleEntry {
  switch (block.kind) {
    case 'port':
      return { ...entry, ports: [...entry.ports, block.name] }
    case 'use-case':
      return { ...entry, useCases: [...entry.useCases, { name: block.name, uses: block.uses }] }
    case 'adapter':
      return { ...entry, adapters: [...entry.adapters, { name: block.name, port: block.port }] }
  }
}
