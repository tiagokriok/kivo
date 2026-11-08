import type { Readable } from 'node:stream'
import { main as kivoMain } from '../../packages/cli/src/main.js'
import { main as createKivoMain } from '../../packages/create-kivo/src/main.js'

export type RunCliOptions = {
  cwd: string
  isTTY?: boolean
  stdin?: Readable
}

export type RunCliResult = {
  code: number
  stdout: string
  stderr: string
  json?: unknown
}

const mains = { kivo: kivoMain, 'create-kivo': createKivoMain }

export async function runCli(argv: string[], options: RunCliOptions): Promise<RunCliResult> {
  const [bin, ...args] = argv
  const main = mains[bin as keyof typeof mains]
  if (!main) throw new Error(`unknown bin: ${bin}`)

  const output = { stdout: '', stderr: '' }
  const append = (stream: keyof typeof output, chunk: string) => {
    output[stream] += chunk
  }
  const code = await main(args, {
    cwd: options.cwd,
    isTTY: options.isTTY ?? false,
    stdin: options.stdin,
    stdout: { write: (chunk) => append('stdout', chunk) },
    stderr: { write: (chunk) => append('stderr', chunk) },
  })

  return { code, ...output, json: tryParse(output.stdout) }
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
