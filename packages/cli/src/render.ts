import { createHash } from 'node:crypto'
import type { Manifest } from './manifest.js'

export const REGISTRY_PATH = 'src/modules.generated.ts'

export const moduleNamePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export const reservedModuleNames: ReadonlySet<string> = new Set([
  'health',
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

export function hashContents(contents: string): string {
  return `sha256:${createHash('sha256').update(contents).digest('hex')}`
}

export function toPascalCase(name: string): string {
  return name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

export const moduleFilePath = (name: string) => `src/modules/${name}/${name}.module.ts`

function renderModuleFile(name: string): string {
  return `import { Hono } from 'hono'
import type { AppEnv } from '../../env'

export function create${toPascalCase(name)}Module() {
  return new Hono<AppEnv>()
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
  const routes = names.map((name) => `\n  .route('/${name}', create${toPascalCase(name)}Module())`)
  return `import { Hono } from 'hono'
import type { AppEnv } from './env'
${imports.join('')}
export const modules = new Hono<AppEnv>()${routes.join('')}
`
}

export function renderManifestFiles(manifest: Manifest): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of Object.keys(manifest.modules)) {
    files[moduleFilePath(name)] = renderModuleFile(name)
  }
  files[REGISTRY_PATH] = renderRegistry(manifest)
  return files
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
