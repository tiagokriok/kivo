import type { Readable } from 'node:stream'
import type { CapabilityRegistry } from '../../packages/cli/src/capabilities.js'
import { createMain } from '../../packages/cli/src/create.js'
import type { Exec, ExecResult, Fs } from '../../packages/cli/src/io.js'
import { main as kivoMain } from '../../packages/cli/src/main.js'
import type { Releases } from '../../packages/cli/src/releases.js'

export type RunCliOptions = {
  cwd: string
  isTTY?: boolean
  stdin?: Readable
  env?: Record<string, string | undefined>
  fs?: Partial<Fs>
  capabilities?: CapabilityRegistry
  releases?: Releases
  exec?: (cmd: string, args: string[], cwd: string, input?: string) => ExecResult | undefined
}

export type ExecCall = { cmd: string; args: string[]; cwd: string }

export type RunCliResult = {
  code: number
  stdout: string
  stderr: string
  json?: unknown
  calls: ExecCall[]
}

const mains = { kivo: kivoMain, 'create-kivo': createMain }

export async function runCli(argv: string[], options: RunCliOptions): Promise<RunCliResult> {
  const [bin, ...args] = argv
  const main = mains[bin as keyof typeof mains]
  if (!main) throw new Error(`unknown bin: ${bin}`)

  const output = { stdout: '', stderr: '' }
  const append = (stream: keyof typeof output, chunk: string) => {
    output[stream] += chunk
  }
  const calls: ExecCall[] = []
  const exec: Exec = async (cmd, args, { cwd, input }) => {
    calls.push({ cmd, args, cwd })
    const custom = options.exec?.(cmd, args, cwd, input)
    if (custom) return custom
    return { code: args[0] === 'rev-parse' ? 128 : 0, stdout: '' }
  }
  const code = await main(args, {
    cwd: options.cwd,
    isTTY: options.isTTY ?? false,
    stdin: options.stdin,
    env: options.env ?? {},
    exec,
    fs: options.fs,
    capabilities: options.capabilities,
    releases: options.releases,
    stdout: { write: (chunk) => append('stdout', chunk) },
    stderr: { write: (chunk) => append('stderr', chunk) },
  })

  return { code, ...output, calls, json: tryParse(output.stdout) }
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
