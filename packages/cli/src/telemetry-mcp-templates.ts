import type { Manifest } from './manifest.js'
import { isTraced } from './telemetry-async-templates.js'

export const TELEMETRY_MCP_PATH = 'src/shared/telemetry/mcp.ts'
export const TELEMETRY_MCP_TEST_PATH = 'src/shared/telemetry/mcp.test.ts'

export const tracesMcp = (manifest: Manifest) =>
  isTraced(manifest) && Boolean(manifest.capabilities.mcp)

export const mcpTracingFiles = (manifest: Manifest): Record<string, string> =>
  tracesMcp(manifest)
    ? {
        [TELEMETRY_MCP_PATH]: mcpTracingFile(),
        [TELEMETRY_MCP_TEST_PATH]: mcpTracingTestFile(manifest),
      }
    : {}

export const mcpTracingHint =
  'telemetry: every MCP tool call is a "tools/call <tool>" span (mcp.method.name, gen_ai.tool.name) under the request span. Tool arguments and results are never recorded'

export const mcpTracingFile =
  () => `import { type Context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { Telemetry } from '../ports/telemetry.port'
import { runInContext } from './tracing'

export type McpTelemetry = () => Telemetry | undefined

export async function traceMcpTool<T>(
  telemetry: McpTelemetry | undefined,
  tool: string,
  parent: Context,
  run: () => Promise<T> | T,
): Promise<T> {
  const active = telemetry?.()
  if (!active?.enabled) return run()
  const span = active.tracer.startSpan(
    \`tools/call \${tool}\`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        'mcp.method.name': 'tools/call',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': tool,
      },
    },
    parent,
  )
  try {
    return await runInContext(trace.setSpan(parent, span), run)
  } catch (error) {
    span.setAttribute('error.type', 'tool_error')
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}
`

export const mcpTracingTestFile = (manifest: Manifest) => {
  const auth = Boolean(manifest.capabilities.auth)
  return `import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { handleMcpRequest } from '../mcp/server'
import { McpToolError, type McpToolMap } from '../ports/mcp.port'
import { createRecordingTelemetry, parentSpanId } from './memory-exporter'
import { runInContext } from './tracing'

const tools = {
  add: {
    description: 'Add two numbers',
    input: z.object({ a: z.number(), b: z.number() }),
    handler: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
  },
  refuse: {
    description: 'Fails on purpose',
    input: z.object({}),
    handler: () => {
      throw new McpToolError('secret-token')
    },
  },
} satisfies McpToolMap

async function callTools(run: (client: Client) => Promise<void>) {
  const recording = createRecordingTelemetry()
  const request = recording.telemetry.tracer.startSpan('request')
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await runInContext(trace.setSpan(ROOT_CONTEXT, request), async () => {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) =>
          handleMcpRequest(
            new Request(input, init),
            tools,
            { name: 'test', version: '0.0.0' },${auth ? "\n            { user: { id: 'user_1' } }," : ''}
            () => recording.telemetry,
          ),
      }),
    )
    await run(client)
  })
  await client.close()
  request.end()
  await recording.telemetry.flush()
  return recording
}

describe('mcp tool spans', () => {
  it('records a span per tool call under the active span without arguments or results', async () => {
    const { named, spans } = await callTools(async (client) => {
      await client.callTool({ name: 'add', arguments: { a: 20, b: 22 } })
    })

    const call = named('tools/call add')
    expect(call?.kind).toBe(SpanKind.SERVER)
    expect(call?.attributes).toMatchObject({
      'mcp.method.name': 'tools/call',
      'gen_ai.tool.name': 'add',
    })
    expect(parentSpanId(call)).toBe(named('request')?.spanContext().spanId)
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toMatch(/22|42/)
  })

  it('marks a failing tool without leaking its message', async () => {
    const { named, spans } = await callTools(async (client) => {
      await client.callTool({ name: 'refuse', arguments: {} })
    })

    const call = named('tools/call refuse')
    expect(call?.status.code).toBe(2)
    expect(call?.attributes['error.type']).toBe('tool_error')
    expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toContain(
      'secret-token',
    )
  })

  it('records nothing for calls that are not tool calls', async () => {
    const { spans } = await callTools(async (client) => {
      await client.listTools()
    })

    expect(spans.map((span) => span.name)).toEqual(['request'])
  })
})
`
}
