import { d1AdapterFile } from './drizzle-d1-templates.js'
import { postgresAdapterFile, postgresSchemaFile } from './drizzle-postgres-templates.js'
import { dbAdapterFile, dbAdapterTestFile, dbSchemaFile } from './drizzle-templates.js'
import type { Manifest } from './manifest.js'
import { prismaAdapterFile, prismaAdapterTestFile } from './prisma-templates.js'
import { LINE_WIDTH, toCamelCase, toPascalCase } from './render.js'

export type ResourceConfig = NonNullable<Manifest['modules'][string]['resource']>

export const toKebabCase = (pascal: string) =>
  pascal.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

export function resourceNames(
  module: string,
  resource: Pick<ResourceConfig, 'entity' | 'adapter'>,
  dbProvider?: string,
) {
  const dbFlavor = dbProvider === 'prisma' ? 'Prisma' : 'Drizzle'
  const entityKebab = toKebabCase(resource.entity)
  const port = `${entityKebab}-repository`
  return {
    module,
    entity: resource.entity,
    entityKebab,
    port,
    listUseCase: `list-${module}`,
    getUseCase: `get-${entityKebab}`,
    createUseCase: `create-${entityKebab}`,
    updateUseCase: `update-${entityKebab}`,
    deleteUseCase: `delete-${entityKebab}`,
    dbFlavor,
    adapter: `${resource.adapter === 'db' ? dbFlavor.toLowerCase() : 'in-memory'}-${port}`,
  }
}

export type Names = ReturnType<typeof resourceNames>

export function ownedUseCases(n: Names, resource: Pick<ResourceConfig, 'crud'>): string[] {
  const readOnly = [n.listUseCase, n.getUseCase]
  if (!resource.crud) return readOnly
  return [...readOnly, n.createUseCase, n.updateUseCase, n.deleteUseCase]
}

const base = (module: string) => `src/modules/${module}`

export function signature(head: string, params: string, returns = ''): string {
  const inline = `${head}(${params})${returns} {`
  if (inline.length <= LINE_WIDTH) return inline
  return `${head}(\n  ${params},\n)${returns} {`
}

export function objectCall(indent: string, prefix: string, fn: string, key: string, tail: string) {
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

export function assignment(indent: string, name: string, value: string) {
  const inline = `${indent}const ${name} = ${value}`
  if (inline.length <= LINE_WIDTH) return inline
  return `${indent}const ${name} =\n${indent}  ${value}`
}

function importType(names: string[], path: string): string {
  const sorted = [...names].sort()
  const inline = `import type { ${sorted.join(', ')} } from '${path}'`
  if (sorted.length === 1 || inline.length <= LINE_WIDTH) return inline
  return `import type {\n${sorted.map((name) => `  ${name},`).join('\n')}\n} from '${path}'`
}

function method(name: string, params: string[], returns: string) {
  const inline = `  ${name}(${params.join(', ')}): ${returns}`
  if (inline.length <= LINE_WIDTH) return inline
  return `  ${name}(\n${params.map((param) => `    ${param},`).join('\n')}\n  ): ${returns}`
}

function executeProp(params: string, call: string) {
  const inline = `    execute: ${params} => ${call},`
  if (inline.length <= LINE_WIDTH) return inline
  return `    execute: ${params} =>\n      ${call},`
}

function crudFakes(indent: string): string {
  return [
    "create: async (input: { name: string }) => ({ id: '2', ...input })",
    'update: async () => undefined',
    'remove: async () => false',
  ]
    .map((line) => `\n${indent}${line},`)
    .join('')
}

function fakeRepo(indent: string, repo: string, overrides: Record<string, string> = {}) {
  const defaults: Record<string, string> = {
    list: 'async () => []',
    getById: 'async () => undefined',
    create: "async (input: { name: string }) => ({ id: '2', ...input })",
    update: 'async () => undefined',
    remove: 'async () => false',
  }
  const entries = Object.entries({ ...defaults, ...overrides })
  const body = entries.map(([key, value]) => `${indent}  ${key}: ${value},`).join('\n')
  return `${indent}const ${repo} = {\n${body}\n${indent}}`
}

function renderEntity(n: Names): string {
  return `export type ${n.entity} = { id: string; name: string }
`
}

function renderPort(n: Names, crud: boolean): string {
  const e = n.entity
  const crudMethods = crud
    ? [
        method('create', ['input: Draft'], `Promise<${e}>`),
        method('update', ['id: string', 'input: Partial<Draft>'], `Promise<${e} | undefined>`),
        method('remove', ['id: string'], 'Promise<boolean>'),
      ]
    : []
  const draft = crud ? `\nexport type Draft = Omit<${e}, 'id'>\n` : ''
  return `import type { ${e} } from '../entities/${n.entityKebab}.entity'
${draft}
export type ${e}Repository = {
  list(): Promise<${e}[]>
  getById(id: string): Promise<${e} | undefined>
${crudMethods.map((line) => `${line}\n`).join('')}}
`
}

function renderUseCase(n: Names, name: string, params: string, call: string): string {
  const pascal = toPascalCase(name)
  const repo = `${toCamelCase(n.entity)}Repository`
  const names = [`${n.entity}Repository`, ...(params.includes('Draft') ? ['Draft'] : [])]
  return `${importType(names, `../../domain/ports/${n.port}.port`)}

export type ${pascal}Deps = {
  ${repo}: ${n.entity}Repository
}

${signature(`export function create${pascal}`, `deps: ${pascal}Deps`)}
  return {
${executeProp(params, `deps.${repo}.${call}`)}
  }
}

${returnTypeAlias(pascal)}
`
}

function renderAdapter(n: Names, crud: boolean): string {
  const factory = `createInMemory${n.entity}Repository`
  if (crud) {
    return `import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import type { ${n.entity}Repository } from '../../domain/ports/${n.port}.port'

${signature(`export function ${factory}`, `seed: ${n.entity}[] = []`, `: ${n.entity}Repository`)}
  const items = [...seed]
  let sequence = items.length
  return {
    list: async () => [...items],
    getById: async (id) => items.find((item) => item.id === id),
    create: async (input) => {
      sequence += 1
      const item = { ...input, id: String(sequence) }
      items.push(item)
      return item
    },
    update: async (id, input) => {
      const index = items.findIndex((item) => item.id === id)
      const current = items[index]
      if (!current) return undefined
      const updated = { ...current, ...input, id }
      items[index] = updated
      return updated
    },
    remove: async (id) => {
      const index = items.findIndex((item) => item.id === id)
      if (index === -1) return false
      items.splice(index, 1)
      return true
    },
  }
}
`
  }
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

function renderController(
  n: Names,
  validation: ResourceConfig['validation'],
  crud: boolean,
  guarded: boolean,
) {
  const pascal = toPascalCase(n.module)
  const zod = validation === 'zod'
  const uses = [
    { path: n.createUseCase, on: crud },
    { path: n.deleteUseCase, on: crud },
    { path: n.getUseCase, on: true },
    { path: n.listUseCase, on: true },
    { path: n.updateUseCase, on: crud },
  ].filter((use) => use.on)
  const typeOf = (path: string) => toPascalCase(path)
  const keyOf = (path: string) => toCamelCase(path)
  const list = keyOf(n.listUseCase)
  const get = keyOf(n.getUseCase)
  const imports = [
    ...(zod ? ["import { zValidator } from '@hono/zod-validator'"] : []),
    "import { Hono } from 'hono'",
    ...(zod ? ["import { z } from 'zod'"] : []),
    "import type { AppEnv } from '../../../../env'",
    ...(guarded ? [REQUIRE_AUTH_IMPORT] : []),
    ...uses.map(
      (use) =>
        `import type { ${typeOf(use.path)} } from '../../application/use-cases/${use.path}.use-case'`,
    ),
    ...(crud && !zod ? [`import type { Draft } from '../../domain/ports/${n.port}.port'`] : []),
  ]
  const schemas = zod
    ? [
        'const idParam = z.object({ id: z.string().min(1) })',
        ...(crud
          ? [
              'const createBody = z.object({ name: z.string().min(1) })',
              'const updateBody = createBody.partial()',
            ]
          : []),
      ].join('\n')
    : ''
  const validator = zod ? " zValidator('param', idParam)," : ''
  const idRead = zod ? "const { id } = c.req.valid('param')" : "const id = c.req.param('id')"
  const sig = signature(
    `export function create${pascal}Controller`,
    `resolve: (env: AppEnv['Bindings']) => ${pascal}Services`,
  )
  const serviceLines = [
    `  ${list}: ${typeOf(n.listUseCase)}`,
    `  ${get}: ${typeOf(n.getUseCase)}`,
    ...(crud
      ? [
          `  ${keyOf(n.createUseCase)}: ${typeOf(n.createUseCase)}`,
          `  ${keyOf(n.updateUseCase)}: ${typeOf(n.updateUseCase)}`,
          `  ${keyOf(n.deleteUseCase)}: ${typeOf(n.deleteUseCase)}`,
        ]
      : []),
  ]
  const createKey = keyOf(n.createUseCase)
  const updateKey = keyOf(n.updateUseCase)
  const deleteKey = keyOf(n.deleteUseCase)
  const createBodyRead = zod ? "c.req.valid('json')" : 'await c.req.json<Draft>()'
  const updateBodyRead = zod ? "c.req.valid('json')" : 'await c.req.json<Partial<Draft>>()'
  const crudRoutes = crud
    ? `
    .post('/',${zod ? " zValidator('json', createBody)," : ''} async (c) => {
      const body = ${createBodyRead}
      const { ${createKey} } = resolve(c.env)
      return c.json(await ${createKey}.execute(body), 201)
    })
    .patch('/:id',${zod ? " zValidator('param', idParam), zValidator('json', updateBody)," : ''} async (c) => {
      ${idRead}
      const body = ${updateBodyRead}
      const { ${updateKey} } = resolve(c.env)
      const item = await ${updateKey}.execute(id, body)
      return item ? c.json(item) : c.json({ error: 'Not found' }, 404)
    })
    .delete('/:id',${validator} async (c) => {
      ${idRead}
      const { ${deleteKey} } = resolve(c.env)
      const removed = await ${deleteKey}.execute(id)
      return removed ? c.body(null, 204) : c.json({ error: 'Not found' }, 404)
    })`
    : ''
  return `${imports.join('\n')}

${schemas ? `${schemas}\n\n` : ''}export type ${pascal}Services = {
${serviceLines.join('\n')}
}

${sig}
  return new Hono<AppEnv>()${guarded ? '\n    .use(requireAuth)' : ''}
    .get('/', async (c) => {
      const { ${list} } = resolve(c.env)
      return c.json(await ${list}.execute())
    })
    .get('/:id',${validator} async (c) => {
      ${idRead}
      const { ${get} } = resolve(c.env)
      const item = await ${get}.execute(id)
      return item ? c.json(item) : c.json({ error: 'Not found' }, 404)
    })${crudRoutes}
}
`
}

function openApiRoute(name: string, method: string, path: string, parts: string[]) {
  return `const ${name} = createRoute({
  method: '${method}',
  path: '${path}',
${parts.map((part) => `  ${part.replaceAll('\n', '\n  ')},`).join('\n')}
})`
}

const openApiResponses = (entries: string[]) => `responses: {
${entries.map((entry) => `  ${entry},`).join('\n')}
}`

const okResponse = (status: number, description: string, schema: string) =>
  `${status}: { description: '${description}', content: json(${schema}) }`

const invalidResponse = okResponse(400, 'Invalid request', 'invalidSchema')
const notFoundResponse = okResponse(404, 'Not found', 'notFoundSchema')
const unauthorizedResponse = okResponse(401, 'Unauthorized', 'unauthorizedSchema')
const securityPart = 'security: [{ bearer: [] }]'
const idRequest = 'request: { params: idParam }'

export function renderOpenApiController(
  n: Names,
  crud: boolean,
  { guarded = false }: { guarded?: boolean } = {},
) {
  const pascal = toPascalCase(n.module)
  const uses = [
    { path: n.createUseCase, on: crud },
    { path: n.deleteUseCase, on: crud },
    { path: n.getUseCase, on: true },
    { path: n.listUseCase, on: true },
    { path: n.updateUseCase, on: crud },
  ].filter((use) => use.on)
  const typeOf = (path: string) => toPascalCase(path)
  const keyOf = (path: string) => toCamelCase(path)
  const list = keyOf(n.listUseCase)
  const get = keyOf(n.getUseCase)
  const createKey = keyOf(n.createUseCase)
  const updateKey = keyOf(n.updateUseCase)
  const deleteKey = keyOf(n.deleteUseCase)
  const imports = [
    "import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'",
    "import type { AppEnv } from '../../../../env'",
    ...(guarded
      ? ["import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'"]
      : []),
    ...uses.map(
      (use) =>
        `import type { ${typeOf(use.path)} } from '../../application/use-cases/${use.path}.use-case'`,
    ),
  ]
  const schemas = [
    'const idParam = z.object({ id: z.string().min(1) })',
    ...(crud
      ? [
          'const createBody = z.object({ name: z.string().min(1) })',
          'const updateBody = createBody.partial()',
        ]
      : []),
    'const itemSchema = z.object({ id: z.string(), name: z.string() })',
    'const notFoundSchema = z.object({ error: z.string() })',
    'const invalidSchema = z.object({ success: z.literal(false), error: z.unknown() })',
    ...(guarded ? ['const unauthorizedSchema = z.object({ error: z.string() })'] : []),
    "const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })",
  ]
  const body = (schema: string) =>
    `request: {\n  params: idParam,\n  body: { content: json(${schema}), required: true },\n}`
  const responses = (entries: string[]) =>
    openApiResponses(guarded ? [...entries, unauthorizedResponse].sort() : entries)
  const route = (name: string, method: string, path: string, parts: string[]) =>
    openApiRoute(name, method, path, guarded ? [securityPart, ...parts] : parts)
  const routes = [
    route('listRoute', 'get', '/', [
      responses([okResponse(200, 'List items', 'z.array(itemSchema)')]),
    ]),
    route('getRoute', 'get', '/{id}', [
      idRequest,
      responses([okResponse(200, 'Get an item', 'itemSchema'), invalidResponse, notFoundResponse]),
    ]),
    ...(crud
      ? [
          route('postRoute', 'post', '/', [
            'request: { body: { content: json(createBody), required: true } }',
            responses([okResponse(201, 'Create an item', 'itemSchema'), invalidResponse]),
          ]),
          route('patchRoute', 'patch', '/{id}', [
            body('updateBody'),
            responses([
              okResponse(200, 'Update an item', 'itemSchema'),
              invalidResponse,
              notFoundResponse,
            ]),
          ]),
          route('deleteRoute', 'delete', '/{id}', [
            idRequest,
            responses([
              "204: { description: 'Delete an item' }",
              invalidResponse,
              notFoundResponse,
            ]),
          ]),
        ]
      : []),
  ]
  const sig = signature(
    `export function create${pascal}Controller`,
    `resolve: (env: AppEnv['Bindings']) => ${pascal}Services`,
  )
  const serviceLines = [
    `  ${list}: ${typeOf(n.listUseCase)}`,
    `  ${get}: ${typeOf(n.getUseCase)}`,
    ...(crud
      ? [
          `  ${createKey}: ${typeOf(n.createUseCase)}`,
          `  ${updateKey}: ${typeOf(n.updateUseCase)}`,
          `  ${deleteKey}: ${typeOf(n.deleteUseCase)}`,
        ]
      : []),
  ]
  const crudHandlers = crud
    ? `
    .openapi(postRoute, async (c) => {
      const body = c.req.valid('json')
      const { ${createKey} } = resolve(c.env)
      return c.json(await ${createKey}.execute(body), 201)
    })
    .openapi(patchRoute, async (c) => {
      const { id } = c.req.valid('param')
      const body = c.req.valid('json')
      const { ${updateKey} } = resolve(c.env)
      const item = await ${updateKey}.execute(id, body)
      return item ? c.json(item, 200) : c.json({ error: 'Not found' }, 404)
    })
    .openapi(deleteRoute, async (c) => {
      const { id } = c.req.valid('param')
      const { ${deleteKey} } = resolve(c.env)
      const removed = await ${deleteKey}.execute(id)
      return removed ? c.body(null, 204) : c.json({ error: 'Not found' }, 404)
    })`
    : ''
  return `${imports.join('\n')}

${schemas.join('\n')}

${routes.join('\n\n')}

export type ${pascal}Services = {
${serviceLines.join('\n')}
}

${sig}
  ${guarded ? 'const app = new OpenAPIHono<AppEnv>()\n  app.use(requireAuth)\n  return app' : 'return new OpenAPIHono<AppEnv>()'}
    .openapi(listRoute, async (c) => {
      const { ${list} } = resolve(c.env)
      return c.json(await ${list}.execute(), 200)
    })
    .openapi(getRoute, async (c) => {
      const { id } = c.req.valid('param')
      const { ${get} } = resolve(c.env)
      const item = await ${get}.execute(id)
      return item ? c.json(item, 200) : c.json({ error: 'Not found' }, 404)
    })${crudHandlers}
}
`
}

type ModuleOptions = {
  crud: boolean
  adapter?: ResourceConfig['adapter']
  openapi: boolean
  dbProvider?: string
}

function renderModule(n: Names, { crud, adapter, openapi, dbProvider }: ModuleOptions): string {
  const pascal = toPascalCase(n.module)
  const repo = `${toCamelCase(n.entity)}Repository`
  const db = adapter === 'db'
  const factory = `create${db ? n.dbFlavor : 'InMemory'}${n.entity}Repository`
  const sorted = [
    ...(crud ? [n.createUseCase, n.deleteUseCase] : []),
    n.getUseCase,
    n.listUseCase,
    ...(crud ? [n.updateUseCase] : []),
  ]
  const serviceOrder = [
    n.listUseCase,
    n.getUseCase,
    ...(crud ? [n.createUseCase, n.updateUseCase, n.deleteUseCase] : []),
  ]
  const useCaseImports = sorted.map(
    (name) =>
      `import { create${toPascalCase(name)} } from './application/use-cases/${name}.use-case'`,
  )
  const perRequest = db && dbProvider === 'drizzle-d1'
  const serviceIndent = perRequest ? '      ' : '    '
  const services = serviceOrder.map((name) =>
    objectCall(serviceIndent, `${toCamelCase(name)}: `, `create${toPascalCase(name)}`, repo, ','),
  )
  const honoImport = openapi
    ? "import { OpenAPIHono } from '@hono/zod-openapi'"
    : "import { Hono } from 'hono'"
  const client = perRequest ? 'createDb' : 'db'
  const head = `${honoImport}
import type { AppEnv } from '../../env'
${db ? `import { ${client} } from '../../shared/db/client'\n` : ''}import { create${pascal}Controller } from './adapters/inbound/${n.module}.controller'
import { ${factory} } from './adapters/outbound/${n.adapter}.adapter'
${useCaseImports.join('\n')}
`
  const hono = `new ${openapi ? 'OpenAPIHono' : 'Hono'}<AppEnv>()`
  if (perRequest) {
    const route = `  return ${hono}.route('/', create${pascal}Controller(servicesFor))`
    const perRequestReturn =
      route.length <= LINE_WIDTH
        ? route
        : `  return ${hono}.route(\n    '/',\n    create${pascal}Controller(servicesFor),\n  )`
    return `${head}
export function create${pascal}Module() {
  const servicesFor = (env: AppEnv['Bindings']) => {
${assignment('    ', repo, `${factory}(createDb(env))`)}
    return {
${services.join('\n')}
    }
  }
${perRequestReturn}
}
`
  }
  return `${head}
export function create${pascal}Module() {
${assignment('  ', repo, `${factory}(${db ? 'db' : ''})`)}
  const services = {
${services.join('\n')}
  }
  return ${hono}.route(
    '/',
    create${pascal}Controller(() => services),
  )
}
`
}

function renderListTest(n: Names, crud: boolean): string {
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
      getById: async () => undefined,${crud ? crudFakes('      ') : ''}
    }
${objectCall('    ', 'const useCase = ', `create${list}`, repo, '')}

    expect(await useCase.execute()).toEqual(items)
  })
})
`
}

function renderGetTest(n: Names, crud: boolean): string {
  const get = toPascalCase(n.getUseCase)
  const repo = `${toCamelCase(n.entity)}Repository`
  return `import { describe, expect, it } from 'vitest'
import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import { create${get} } from './${n.getUseCase}.use-case'

describe('${toCamelCase(n.getUseCase)}', () => {
  const item: ${n.entity} = { id: '1', name: 'first' }
  const ${repo} = {
    list: async () => [item],
    getById: async (id: string) => (id === item.id ? item : undefined),${crud ? crudFakes('    ') : ''}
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

const REQUIRE_AUTH_IMPORT =
  "import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'"

const guardedApp = (pascal: string) => `const controller = create${pascal}Controller(() => services)

const app = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.set('user', { id: 'user-1' })
    await next()
  })
  .route('/', controller)`

const unauthenticatedTest = `
  it('returns 401 without a user', async () => {
    const response = await controller.request('/')

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })
`

function renderControllerTest(
  n: Names,
  validation: ResourceConfig['validation'],
  crud: boolean,
  guarded: boolean,
) {
  const pascal = toPascalCase(n.module)
  const listKey = toCamelCase(n.listUseCase)
  const getKey = toCamelCase(n.getUseCase)
  const createKey = toCamelCase(n.createUseCase)
  const updateKey = toCamelCase(n.updateUseCase)
  const deleteKey = toCamelCase(n.deleteUseCase)
  const crudServices = crud
    ? `
  ${createKey}: {
    execute: async (input: { name: string }) => ({ id: '2', ...input }),
  },
  ${updateKey}: {
    execute: async (id: string, input: { name?: string }) =>
      id === item.id ? { ...item, ...input } : undefined,
  },
  ${deleteKey}: {
    execute: async (id: string) => id === item.id,
  },`
    : ''
  const send = crud
    ? `
const send = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
`
    : ''
  const zod = validation === 'zod'
  const crudTests = crud
    ? `
  it('creates an item', async () => {
    const response = await send('/', 'POST', { name: 'new' })

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: '2', name: 'new' })
  })
${
  zod
    ? `
  it('rejects an invalid create body', async () => {
    const response = await send('/', 'POST', {})

    expect(response.status).toBe(400)
  })
`
    : ''
}
  it('updates an item', async () => {
    const response = await send('/1', 'PATCH', { name: 'renamed' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: '1', name: 'renamed' })
  })
${
  zod
    ? `
  it('rejects an invalid update body', async () => {
    const response = await send('/1', 'PATCH', { name: '' })

    expect(response.status).toBe(400)
  })
`
    : ''
}
  it('returns 404 when updating an unknown id', async () => {
    const response = await send('/missing', 'PATCH', { name: 'renamed' })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })

  it('deletes an item', async () => {
    const response = await send('/1', 'DELETE')

    expect(response.status).toBe(204)
  })

  it('returns 404 when deleting an unknown id', async () => {
    const response = await send('/missing', 'DELETE')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })
`
    : ''
  return `${guarded ? "import { Hono } from 'hono'\n" : ''}import { describe, expect, it } from 'vitest'
${guarded ? "import type { AppEnv } from '../../../../env'\n" : ''}import type { ${n.entity} } from '../../domain/entities/${n.entityKebab}.entity'
import { create${pascal}Controller } from './${n.module}.controller'

const item: ${n.entity} = { id: '1', name: 'first' }

const services = {
  ${listKey}: { execute: async () => [item] },
  ${getKey}: {
    execute: async (id: string) => (id === item.id ? item : undefined),
  },${crudServices}
}

${guarded ? guardedApp(pascal) : `const app = create${pascal}Controller(() => services)`}
${send}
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
${guarded ? unauthenticatedTest : ''}${crudTests}})
`
}

function useCaseTest(
  n: Names,
  name: string,
  cases: { title: string; repo: Record<string, string>; call: string; expected: string }[],
): string {
  const pascal = toPascalCase(name)
  const repo = `${toCamelCase(n.entity)}Repository`
  const body = cases
    .map(
      (testCase) => `  it('${testCase.title}', async () => {
${fakeRepo('    ', repo, testCase.repo)}
${objectCall('    ', 'const useCase = ', `create${pascal}`, repo, '')}

    expect(await useCase.execute(${testCase.call})).${testCase.expected}
  })`,
    )
    .join('\n\n')
  return `import { describe, expect, it } from 'vitest'
import { create${pascal} } from './${name}.use-case'

describe('${toCamelCase(name)}', () => {
${body}
})
`
}

function renderCreateTest(n: Names): string {
  return useCaseTest(n, n.createUseCase, [
    {
      title: 'creates the item through the repository',
      repo: {},
      call: "{ name: 'new' }",
      expected: "toEqual({ id: '2', name: 'new' })",
    },
  ])
}

function renderUpdateTest(n: Names): string {
  return useCaseTest(n, n.updateUseCase, [
    {
      title: 'returns the updated item',
      repo: {
        update: "async (id: string, input: { name?: string }) => ({ id, name: 'first', ...input })",
      },
      call: "'1', { name: 'renamed' }",
      expected: "toEqual({ id: '1', name: 'renamed' })",
    },
    {
      title: 'returns undefined when the item does not exist',
      repo: {},
      call: "'missing', { name: 'renamed' }",
      expected: 'toBeUndefined()',
    },
  ])
}

function renderDeleteTest(n: Names): string {
  return useCaseTest(n, n.deleteUseCase, [
    {
      title: 'returns true when the item was removed',
      repo: { remove: 'async () => true' },
      call: "'1'",
      expected: 'toBe(true)',
    },
    {
      title: 'returns false when the item does not exist',
      repo: {},
      call: "'missing'",
      expected: 'toBe(false)',
    },
  ])
}

function resourcePaths(module: string, resource: ResourceConfig, dbProvider?: string) {
  const n = resourceNames(module, resource, dbProvider)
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
    schema: `${root}/adapters/outbound/${n.entityKebab}.schema.ts`,
    adapterTest: `${root}/adapters/outbound/${n.adapter}.adapter.test.ts`,
    create: `${root}/application/use-cases/${n.createUseCase}.use-case.ts`,
    update: `${root}/application/use-cases/${n.updateUseCase}.use-case.ts`,
    delete: `${root}/application/use-cases/${n.deleteUseCase}.use-case.ts`,
    createTest: `${root}/application/use-cases/${n.createUseCase}.use-case.test.ts`,
    updateTest: `${root}/application/use-cases/${n.updateUseCase}.use-case.test.ts`,
    deleteTest: `${root}/application/use-cases/${n.deleteUseCase}.use-case.test.ts`,
  }
}

export function resourceFilePaths(
  module: string,
  resource: ResourceConfig,
  dbProvider?: string,
): string[] {
  const { n: _names, ...paths } = resourcePaths(module, resource, dbProvider)
  const tests = [
    paths.listTest,
    paths.getTest,
    paths.controllerTest,
    paths.adapterTest,
    paths.createTest,
    paths.updateTest,
    paths.deleteTest,
  ]
  const dbOnly = [paths.schema, paths.adapterTest]
  const crudOnly = [
    paths.create,
    paths.update,
    paths.delete,
    paths.createTest,
    paths.updateTest,
    paths.deleteTest,
  ]
  return Object.values(paths).filter(
    (path) =>
      (resource.tests || !tests.includes(path)) &&
      (resource.crud || !crudOnly.includes(path)) &&
      (resource.adapter === 'db' || !dbOnly.includes(path)) &&
      !(dbProvider === 'prisma' && path === paths.schema),
  )
}

type DbResourceTemplates = {
  schema?: (module: string) => string
  adapter: (n: Names, crud: boolean) => string
  adapterTest?: (n: Names, crud: boolean) => string
}

const sqliteResourceTemplates: DbResourceTemplates = {
  schema: dbSchemaFile,
  adapter: dbAdapterFile,
}

const dbResourceTemplates: Record<string, DbResourceTemplates> = {
  'drizzle-postgres': { schema: postgresSchemaFile, adapter: postgresAdapterFile },
  'drizzle-d1': { schema: dbSchemaFile, adapter: d1AdapterFile },
  prisma: { adapter: prismaAdapterFile, adapterTest: prismaAdapterTestFile },
}

export function renderResourceFiles(manifest: Manifest, module: string): Record<string, string> {
  const resource = manifest.modules[module]?.resource
  if (!resource) return {}
  const dbProvider = manifest.capabilities.db?.provider
  const { n, ...paths } = resourcePaths(module, resource, dbProvider)
  const { crud, validation } = resource
  const dbTemplates =
    dbResourceTemplates[manifest.capabilities.db?.provider ?? ''] ?? sqliteResourceTemplates
  const openapi = manifest.capabilities.openapi !== undefined
  const files: Record<string, string> = {
    [paths.module]: renderModule(n, {
      crud,
      adapter: resource.adapter,
      openapi,
      dbProvider,
    }),
    [paths.entity]: renderEntity(n),
    [paths.port]: renderPort(n, crud),
    [paths.list]: renderUseCase(n, n.listUseCase, '()', 'list()'),
    [paths.get]: renderUseCase(n, n.getUseCase, '(id: string)', 'getById(id)'),
    [paths.adapter]:
      resource.adapter === 'db' ? dbTemplates.adapter(n, crud) : renderAdapter(n, crud),
    [paths.controller]: openapi
      ? renderOpenApiController(n, crud, { guarded: resource.protected })
      : renderController(n, validation, crud, resource.protected),
  }
  if (crud) {
    files[paths.create] = renderUseCase(n, n.createUseCase, '(input: Draft)', 'create(input)')
    files[paths.update] = renderUseCase(
      n,
      n.updateUseCase,
      '(id: string, input: Partial<Draft>)',
      'update(id, input)',
    )
    files[paths.delete] = renderUseCase(n, n.deleteUseCase, '(id: string)', 'remove(id)')
  }
  if (resource.adapter === 'db') {
    const { schema, adapterTest = dbAdapterTestFile } = dbTemplates
    if (schema) files[paths.schema] = schema(module)
    if (resource.tests) files[paths.adapterTest] = adapterTest(n, crud)
  }
  if (resource.tests) {
    files[paths.listTest] = renderListTest(n, crud)
    files[paths.getTest] = renderGetTest(n, crud)
    files[paths.controllerTest] = renderControllerTest(n, validation, crud, resource.protected)
    if (crud) {
      files[paths.createTest] = renderCreateTest(n)
      files[paths.updateTest] = renderUpdateTest(n)
      files[paths.deleteTest] = renderDeleteTest(n)
    }
  }
  return files
}
