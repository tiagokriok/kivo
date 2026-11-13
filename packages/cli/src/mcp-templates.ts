import { byBiomeOrder } from './events-templates.js'
import type { Manifest } from './manifest.js'
import { eventKey, toPascalCase } from './render.js'

export const MCP_PORT_PATH = 'src/shared/ports/mcp.port.ts'
export const MCP_SERVER_PATH = 'src/shared/mcp/server.ts'
export const MCP_SERVER_TEST_PATH = 'src/shared/mcp/server.test.ts'
export const MCP_MIDDLEWARE_PATH = 'src/shared/middleware/mcp.middleware.ts'
export const MCP_REGISTRY_PATH = 'src/mcp.generated.ts'
export const MCP_DEFAULT_PATH = '/mcp'
export const MAX_MCP_TOOL_NAME = 32

export const mcpToolFilePath = (name: string) => `src/mcp/${name}.tool.ts`
export const mcpToolTestFilePath = (name: string) => `src/mcp/${name}.tool.test.ts`

export const mcpToolNames = (name: string) => {
  const pascal = toPascalCase(name)
  const camel = pascal.charAt(0).toLowerCase() + pascal.slice(1)
  return { schema: `${camel}InputSchema`, tool: `${camel}Tool`, input: `${pascal}Input` }
}

export const mcpPort = () => `import type { z } from 'zod'

export type McpToolDefinition<S extends z.ZodObject = z.ZodObject> = {
  description: string
  input: S
  handler(input: z.output<S>): unknown
}

export type McpToolMap = Record<string, McpToolDefinition>

export class McpToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'McpToolError'
  }
}
`

export const mcpServerFile =
  () => `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { McpToolError, type McpToolMap } from '../ports/mcp.port'

export type McpServerInfo = { name: string; version: string }

const textResult = (text: string, isError: boolean) => ({
  content: [{ type: 'text' as const, text }],
  isError,
})

const failureText = (error: unknown) =>
  error instanceof McpToolError ? error.message : 'tool failed'

export async function handleMcpRequest(
  request: Request,
  tools: McpToolMap,
  info: McpServerInfo,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { allow: 'POST' } })
  }
  const server = new McpServer(info)
  for (const [name, tool] of Object.entries(tools)) {
    server.registerTool(
      name,
      { description: tool.description, inputSchema: tool.input },
      async (input) => {
        try {
          return textResult(JSON.stringify((await tool.handler(input)) ?? null), false)
        } catch (error) {
          return textResult(failureText(error), true)
        }
      },
    )
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
`

export const mcpServerTestFile =
  () => `import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { McpToolError, type McpToolMap } from '../ports/mcp.port'
import { handleMcpRequest } from './server'

const info = { name: 'test-server', version: '1.2.3' }

const add = vi.fn(({ a, b }: { a: number; b: number }) => ({ sum: a + b }))

const tools = {
  add: {
    description: 'Add two numbers',
    input: z.object({ a: z.number(), b: z.number() }),
    handler: add,
  },
  refuse: {
    description: 'Fails on purpose',
    input: z.object({}),
    handler: () => {
      throw new McpToolError('not allowed')
    },
  },
  crash: {
    description: 'Fails with an internal error',
    input: z.object({}),
    handler: () => {
      throw new Error('database password is hunter2')
    },
  },
} satisfies McpToolMap

async function connect(map: McpToolMap = tools) {
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), map, info),
    }),
  )
  return client
}

const textOf = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as { type: string; text: string }[])[0]?.text

describe('mcp server', () => {
  it('identifies itself with the configured name and version', async () => {
    const client = await connect()

    expect(client.getServerVersion()).toMatchObject(info)
    await client.close()
  })

  it('lists every tool with its description and json schema', async () => {
    const client = await connect()

    const { tools: listed } = await client.listTools()

    expect(listed.map((tool) => tool.name).sort()).toEqual(['add', 'crash', 'refuse'])
    expect(listed.find((tool) => tool.name === 'add')).toMatchObject({
      description: 'Add two numbers',
      inputSchema: { type: 'object', required: ['a', 'b'] },
    })
    await client.close()
  })

  it('calls a tool and returns its result as json text', async () => {
    const client = await connect()

    const result = await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })

    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textOf(result) ?? '')).toEqual({ sum: 5 })
    await client.close()
  })

  it('reports invalid input as a tool error without running the handler', async () => {
    const client = await connect()
    add.mockClear()

    const result = await client.callTool({ name: 'add', arguments: { a: 'x' } })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Input validation error')
    expect(add).not.toHaveBeenCalled()
    await client.close()
  })

  it('passes a McpToolError message to the agent', async () => {
    const client = await connect()

    const result = await client.callTool({ name: 'refuse', arguments: {} })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('not allowed')
    await client.close()
  })

  it('hides the message of unexpected errors', async () => {
    const client = await connect()

    const result = await client.callTool({ name: 'crash', arguments: {} })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('tool failed')
    await client.close()
  })

  it('serves each request independently without sessions', async () => {
    const first = await handleMcpRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      tools,
      info,
    )

    expect(first.status).toBe(200)
    expect(first.headers.get('mcp-session-id')).toBeNull()
  })

  it.each(['GET', 'DELETE', 'PUT'])('answers %s with 405 and no stream', async (method) => {
    const response = await handleMcpRequest(
      new Request('http://localhost/mcp', {
        method,
        headers: { accept: 'text/event-stream' },
      }),
      tools,
      info,
    )

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
    expect(response.headers.get('content-type') ?? '').not.toContain('text/event-stream')
  })
})
`

export const mcpMiddlewareFile = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  return node
    ? `import type { MiddlewareHandler } from 'hono'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'
import { mcpTools } from '../../mcp.generated'
import { handleMcpRequest } from '../mcp/server'

const config = getConfig()
const info = { name: config.mcpServerName, version: config.mcpServerVersion }

export const mcpMiddleware: MiddlewareHandler<AppEnv> = (c, next) =>
  c.req.path === config.mcpPath ? handleMcpRequest(c.req.raw, mcpTools, info) : next()
`
    : `import type { MiddlewareHandler } from 'hono'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'
import { mcpTools } from '../../mcp.generated'
import { handleMcpRequest } from '../mcp/server'

export const mcpMiddleware: MiddlewareHandler<AppEnv> = (c, next) => {
  const config = getConfig(c.env)
  if (c.req.path !== config.mcpPath) return next()
  return handleMcpRequest(c.req.raw, mcpTools, {
    name: config.mcpServerName,
    version: config.mcpServerVersion,
  })
}
`
}

export const mcpRegistryFile = (tools: Manifest['mcpTools']) => {
  const names = [...new Set(tools.map((tool) => tool.name))].sort(byBiomeOrder)
  if (names.length === 0) return 'export const mcpTools = {}\n'
  const imports = names.map(
    (name) => `import { ${mcpToolNames(name).tool} } from './mcp/${name}.tool'`,
  )
  const entries = names.map((name) => `  ${eventKey(name)}: ${mcpToolNames(name).tool},\n`)
  return `${imports.join('\n')}

export const mcpTools = {
${entries.join('')}}
`
}

export const mcpToolFile = (name: string) => {
  const { schema, tool, input } = mcpToolNames(name)
  return `import { z } from 'zod'
import type { McpToolDefinition } from '../shared/ports/mcp.port'

export const ${schema} = z.object({
  name: z.string().min(1),
})

export type ${input} = z.infer<typeof ${schema}>

export const ${tool} = {
  description: 'Describe what ${name} does for an agent',
  input: ${schema},
  async handler(input: ${input}) {
    return { message: \`Hello, \${input.name}\` }
  },
} satisfies McpToolDefinition<typeof ${schema}>
`
}

export const mcpToolTestFile = (name: string) => {
  const { schema, tool } = mcpToolNames(name)
  return `import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import { mcpTools } from '../mcp.generated'
import { handleMcpRequest } from '../shared/mcp/server'
import { ${schema}, ${tool} } from './${name}.tool'

describe('${name} tool', () => {
  it('rejects invalid input', () => {
    expect(${schema}.safeParse({}).success).toBe(false)
  })

  it('handles valid input', async () => {
    expect(await ${tool}.handler({ name: 'Ada' })).toEqual({ message: 'Hello, Ada' })
  })

  it('is registered and callable through the mcp server', async () => {
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) =>
          handleMcpRequest(new Request(input, init), mcpTools, { name: 'test', version: '0.0.0' }),
      }),
    )

    const result = await client.callTool({
      name: '${name}',
      arguments: { name: 'Ada' },
    })

    expect(result.isError).toBeFalsy()
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ message: 'Hello, Ada' }) },
    ])
    await client.close()
  })
})
`
}

export const mcpToolFiles = (name: string): Record<string, string> => ({
  [mcpToolFilePath(name)]: mcpToolFile(name),
  [mcpToolTestFilePath(name)]: mcpToolTestFile(name),
})

export const mcpFiles = (manifest: Manifest): Record<string, string> => ({
  [MCP_PORT_PATH]: mcpPort(),
  [MCP_SERVER_PATH]: mcpServerFile(),
  [MCP_SERVER_TEST_PATH]: mcpServerTestFile(),
  [MCP_MIDDLEWARE_PATH]: mcpMiddlewareFile(manifest),
  [MCP_REGISTRY_PATH]: mcpRegistryFile(manifest.mcpTools),
})

export const mcpConfigSchema = () => `
    MCP_PATH: z.preprocess(
      blankToUndefined,
      z
        .string()
        .regex(/^\\/[\\w.~-]+(?:\\/[\\w.~-]+)*$/, 'must start with / and not end with /')
        .default('${MCP_DEFAULT_PATH}'),
    ),
    MCP_SERVER_NAME: z.preprocess(blankToUndefined, z.string().min(1).default('mcp-server')),
    MCP_SERVER_VERSION: z.preprocess(blankToUndefined, z.string().min(1).default('0.1.0')),`

export const mcpConfigMapping = () => `
    mcpPath: env.MCP_PATH,
    mcpServerName: env.MCP_SERVER_NAME,
    mcpServerVersion: env.MCP_SERVER_VERSION,`

export const mcpProviderHints = () => [
  `mcp: the app is an MCP server over stateless Streamable HTTP at MCP_PATH (default ${MCP_DEFAULT_PATH}), also MCP_SERVER_NAME and MCP_SERVER_VERSION. Add tools with: kivo g mcp-tool <name>. The endpoint is open: protect it before exposing the app`,
]
