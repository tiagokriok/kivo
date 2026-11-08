import type { Manifest } from './manifest.js'
import { LINE_WIDTH, toCamelCase, toPascalCase } from './render.js'

export type ResourceConfig = NonNullable<Manifest['modules'][string]['resource']>

export const toKebabCase = (pascal: string) =>
  pascal.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

export function resourceNames(module: string, resource: Pick<ResourceConfig, 'entity'>) {
  const entityKebab = toKebabCase(resource.entity)
  const port = `${entityKebab}-repository`
  return {
    module,
    entity: resource.entity,
    entityKebab,
    port,
    listUseCase: `list-${module}`,
    getUseCase: `get-${entityKebab}`,
    adapter: `in-memory-${port}`,
  }
}

type Names = ReturnType<typeof resourceNames>

const base = (module: string) => `src/modules/${module}`

function signature(head: string, params: string, returns = ''): string {
  const inline = `${head}(${params})${returns} {`
  if (inline.length <= LINE_WIDTH) return inline
  return `${head}(\n  ${params},\n)${returns} {`
}

function objectCall(indent: string, prefix: string, fn: string, key: string, tail: string) {
  const inline = `${indent}${prefix}${fn}({ ${key} })${tail}`
  if (inline.length <= LINE_WIDTH) return inline
  if (`${indent}${prefix}${fn}({`.length <= LINE_WIDTH) {
    return `${indent}${prefix}${fn}({\n${indent}  ${key},\n${indent}})${tail}`
  }
  return `${indent}${prefix.trimEnd()}\n${indent}  ${fn}({\n${indent}    ${key},\n${indent}  })${tail}`
}

function returnTypeAlias(pascal: string) {
  const inline = `export type ${pascal} = ReturnType<typeof create${pascal}>`
  if (inline.length <= LINE_WIDTH) return inline
  return `export type ${pascal} = ReturnType<\n  typeof create${pascal}\n>`
}

function assignment(indent: string, name: string, value: string) {
  const inline = `${indent}const ${name} = ${value}`
  if (inline.length <= LINE_WIDTH) return inline
  return `${indent}const ${name} =\n${indent}  ${value}`
}

function renderEntity(n: Names): string {
  return `export type ${n.entity} = { id: string; name: string }
`
}

function renderPort(n: Names): string {
  return `import type { ${n.entity} } from '../entities/${n.entityKebab}.entity'

export type ${n.entity}Repository = {
  list(): Promise<${n.entity}[]>
  getById(id: string): Promise<${n.entity} | undefined>
}
`
}

function renderUseCase(n: Names, name: string, execute: string): string {
  const pascal = toPascalCase(name)
  const repo = `${toCamelCase(n.entity)}Repository`
  return `import type { ${n.entity}Repository } from '../../domain/ports/${n.port}.port'

export type ${pascal}Deps = {
  ${repo}: ${n.entity}Repository
}

${signature(`export function create${pascal}`, `deps: ${pascal}Deps`)}
  return {
    execute: ${execute.replace('REPO', `deps.${repo}`)},
  }
}

${returnTypeAlias(pascal)}
`
}

function renderAdapter(n: Names): string {
  const factory = `createInMemory${n.entity}Repository`
  return `import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import type { ${n.entity}Repository } from '../../domain/ports/${n.port}.port'

${signature(`export function ${factory}`, `seed: ${n.entity}[] = []`, `: ${n.entity}Repository`)}
  const items = [...seed]
  return {
    list: async () => [...items],
    getById: async (id) => items.find((item) => item.id === id),
  }
}
`
}

function renderController(n: Names, validation: ResourceConfig['validation']): string {
  const pascal = toPascalCase(n.module)
  const list = toPascalCase(n.listUseCase)
  const get = toPascalCase(n.getUseCase)
  const listKey = toCamelCase(n.listUseCase)
  const getKey = toCamelCase(n.getUseCase)
  const zod = validation === 'zod'
  const imports = [
    ...(zod ? ["import { zValidator } from '@hono/zod-validator'"] : []),
    "import { Hono } from 'hono'",
    ...(zod ? ["import { z } from 'zod'"] : []),
    "import type { AppEnv } from '../../../../env'",
    `import type { ${get} } from '../../application/use-cases/${n.getUseCase}.use-case'`,
    `import type { ${list} } from '../../application/use-cases/${n.listUseCase}.use-case'`,
  ]
  const idParam = zod ? 'const idParam = z.object({ id: z.string().min(1) })\n\n' : ''
  const validator = zod ? " zValidator('param', idParam)," : ''
  const idRead = zod ? "const { id } = c.req.valid('param')" : "const id = c.req.param('id')"
  const sig = signature(
    `export function create${pascal}Controller`,
    `resolve: (env: AppEnv['Bindings']) => ${pascal}Services`,
  )
  return `${imports.join('\n')}

${idParam}export type ${pascal}Services = {
  ${listKey}: ${list}
  ${getKey}: ${get}
}

${sig}
  return new Hono<AppEnv>()
    .get('/', async (c) => {
      const { ${listKey} } = resolve(c.env)
      return c.json(await ${listKey}.execute())
    })
    .get('/:id',${validator} async (c) => {
      ${idRead}
      const { ${getKey} } = resolve(c.env)
      const item = await ${getKey}.execute(id)
      return item ? c.json(item) : c.json({ error: 'Not found' }, 404)
    })
}
`
}

function renderModule(n: Names): string {
  const pascal = toPascalCase(n.module)
  const list = toPascalCase(n.listUseCase)
  const get = toPascalCase(n.getUseCase)
  const repo = `${toCamelCase(n.entity)}Repository`
  const factory = `createInMemory${n.entity}Repository`
  return `import { Hono } from 'hono'
import type { AppEnv } from '../../env'
import { create${pascal}Controller } from './adapters/inbound/${n.module}.controller'
import { ${factory} } from './adapters/outbound/${n.adapter}.adapter'
import { create${get} } from './application/use-cases/${n.getUseCase}.use-case'
import { create${list} } from './application/use-cases/${n.listUseCase}.use-case'

export function create${pascal}Module() {
${assignment('  ', repo, `${factory}()`)}
  const services = {
${objectCall('    ', `${toCamelCase(n.listUseCase)}: `, `create${list}`, repo, ',')}
${objectCall('    ', `${toCamelCase(n.getUseCase)}: `, `create${get}`, repo, ',')}
  }
  return new Hono<AppEnv>().route(
    '/',
    create${pascal}Controller(() => services),
  )
}
`
}

function renderListTest(n: Names): string {
  const list = toPascalCase(n.listUseCase)
  const repo = `${toCamelCase(n.entity)}Repository`
  return `import { describe, expect, it } from 'vitest'
import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import { create${list} } from './${n.listUseCase}.use-case'

describe('${toCamelCase(n.listUseCase)}', () => {
  it('returns every item from the repository', async () => {
    const items: ${n.entity}[] = [{ id: '1', name: 'first' }]
    const ${repo} = {
      list: async () => items,
      getById: async () => undefined,
    }
${objectCall('    ', 'const useCase = ', `create${list}`, repo, '')}

    expect(await useCase.execute()).toEqual(items)
  })
})
`
}

function renderGetTest(n: Names): string {
  const get = toPascalCase(n.getUseCase)
  const repo = `${toCamelCase(n.entity)}Repository`
  return `import { describe, expect, it } from 'vitest'
import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import { create${get} } from './${n.getUseCase}.use-case'

describe('${toCamelCase(n.getUseCase)}', () => {
  const item: ${n.entity} = { id: '1', name: 'first' }
  const ${repo} = {
    list: async () => [item],
    getById: async (id: string) => (id === item.id ? item : undefined),
  }
${objectCall('  ', 'const useCase = ', `create${get}`, repo, '')}

  it('returns the item when it exists', async () => {
    expect(await useCase.execute('1')).toEqual(item)
  })

  it('returns undefined when it does not exist', async () => {
    expect(await useCase.execute('missing')).toBeUndefined()
  })
})
`
}

function renderControllerTest(n: Names): string {
  const pascal = toPascalCase(n.module)
  const listKey = toCamelCase(n.listUseCase)
  const getKey = toCamelCase(n.getUseCase)
  return `import { describe, expect, it } from 'vitest'
import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import { create${pascal}Controller } from './${n.module}.controller'

const item: ${n.entity} = { id: '1', name: 'first' }

const services = {
  ${listKey}: { execute: async () => [item] },
  ${getKey}: {
    execute: async (id: string) => (id === item.id ? item : undefined),
  },
}

const app = create${pascal}Controller(() => services)

describe('${n.module} controller', () => {
  it('lists items', async () => {
    const response = await app.request('/')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([item])
  })

  it('gets an item by id', async () => {
    const response = await app.request('/1')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(item)
  })

  it('returns 404 for an unknown id', async () => {
    const response = await app.request('/missing')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })
})
`
}

function resourcePaths(module: string, resource: ResourceConfig) {
  const n = resourceNames(module, resource)
  const root = base(module)
  return {
    n,
    module: `${root}/${module}.module.ts`,
    entity: `${root}/domain/entities/${n.entityKebab}.entity.ts`,
    port: `${root}/domain/ports/${n.port}.port.ts`,
    list: `${root}/application/use-cases/${n.listUseCase}.use-case.ts`,
    get: `${root}/application/use-cases/${n.getUseCase}.use-case.ts`,
    adapter: `${root}/adapters/outbound/${n.adapter}.adapter.ts`,
    controller: `${root}/adapters/inbound/${module}.controller.ts`,
    listTest: `${root}/application/use-cases/${n.listUseCase}.use-case.test.ts`,
    getTest: `${root}/application/use-cases/${n.getUseCase}.use-case.test.ts`,
    controllerTest: `${root}/adapters/inbound/${module}.controller.test.ts`,
  }
}

export function resourceFilePaths(module: string, resource: ResourceConfig): string[] {
  const { n: _names, ...paths } = resourcePaths(module, resource)
  const tests = [paths.listTest, paths.getTest, paths.controllerTest]
  return Object.values(paths).filter((path) => resource.tests || !tests.includes(path))
}

export function renderResourceFiles(
  module: string,
  resource: ResourceConfig,
): Record<string, string> {
  const { n, ...paths } = resourcePaths(module, resource)
  const files: Record<string, string> = {
    [paths.module]: renderModule(n),
    [paths.entity]: renderEntity(n),
    [paths.port]: renderPort(n),
    [paths.list]: renderUseCase(n, n.listUseCase, '() => REPO.list()'),
    [paths.get]: renderUseCase(n, n.getUseCase, '(id: string) => REPO.getById(id)'),
    [paths.adapter]: renderAdapter(n),
    [paths.controller]: renderController(n, resource.validation),
  }
  if (resource.tests) {
    files[paths.listTest] = renderListTest(n)
    files[paths.getTest] = renderGetTest(n)
    files[paths.controllerTest] = renderControllerTest(n)
  }
  return files
}
