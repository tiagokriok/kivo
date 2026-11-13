import { join } from 'node:path'
import { applyGenerated, type GenerateOptions, validateName } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import {
  MAX_MCP_TOOL_NAME,
  MCP_REGISTRY_PATH,
  mcpToolFilePath,
  mcpToolFiles,
  mcpToolTestFilePath,
} from './mcp-templates.js'
import type { PlannedChange } from './plan.js'
import { readIfExists } from './project.js'
import { toPascalCase } from './render.js'

export function validateMcpToolName(name: string | undefined): string {
  const valid = validateName('mcp-tool', name)
  if (valid.length > MAX_MCP_TOOL_NAME) {
    throw new UsageError(`mcp-tool name "${valid}" is longer than ${MAX_MCP_TOOL_NAME} characters`)
  }
  return valid
}

export async function generateMcpTool(
  root: string,
  manifest: Manifest,
  name: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  if (!manifest.capabilities.mcp) {
    throw new UsageError('mcp-tool requires mcp. Run: kivo add mcp --provider hono')
  }
  const pascal = toPascalCase(name)
  const clash = manifest.mcpTools.find(
    (existing) => existing.name !== name && toPascalCase(existing.name) === pascal,
  )
  if (clash) {
    throw new UsageError(`mcp-tool "${name}" collides with "${clash.name}" (same identifier)`)
  }
  const recorded = manifest.mcpTools.some((existing) => existing.name === name)
  const next: Manifest = recorded
    ? manifest
    : { ...manifest, mcpTools: [...manifest.mcpTools, { name }] }
  const toolPaths = [mcpToolFilePath(name), mcpToolTestFilePath(name)]
  const missing = (
    await Promise.all(
      toolPaths.map(async (path) =>
        (await readIfExists(join(root, path))) === null ? path : null,
      ),
    )
  ).filter((path) => path !== null)
  const targets = [...(recorded ? missing : toolPaths), MCP_REGISTRY_PATH]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) =>
      current.mcpTools.some((existing) => existing.name === name) ? mcpToolFiles(name) : {},
  )
  return changes
}
