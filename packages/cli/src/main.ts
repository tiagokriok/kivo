import { parseArgs } from 'node:util'
import { generateModule, validateModuleName } from './generate.js'
import { type CliIo, ExitCode, UsageError } from './io.js'
import type { PlannedChange } from './plan.js'
import { findProject } from './project.js'

const usage = `kivo <command>

Commands:
  generate module <name>   Generate a module (alias: g)

Options:
  --dry-run  Print the plan, write nothing
  --json     Print { ok, code, changes, errors } as JSON
  --help     Show this help
`

type Result = { code: number; changes: PlannedChange[]; errors: string[] }

export async function main(argv: string[], io: CliIo): Promise<number> {
  const json = argv.includes('--json')
  const result = await run(argv, io)
  if (json) {
    io.stdout.write(`${JSON.stringify({ ok: result.code === ExitCode.ok, ...result }, null, 2)}\n`)
  } else {
    for (const change of result.changes) io.stdout.write(`${change.type} ${change.path}\n`)
    for (const error of result.errors) io.stderr.write(`error: ${error}\n`)
    if (result.code === ExitCode.usage) io.stderr.write(`\n${usage}`)
  }
  return result.code
}

async function run(argv: string[], io: CliIo): Promise<Result> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })
    if (values.help) {
      io.stdout.write(usage)
      return { code: ExitCode.ok, changes: [], errors: [] }
    }
    const [command, kind, name, ...extra] = positionals
    if (command !== 'generate' && command !== 'g') {
      throw new UsageError('unknown or missing command')
    }
    if (kind !== 'module') throw new UsageError('unknown or missing generator (expected: module)')
    if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
    const moduleName = validateModuleName(name)
    const { root, manifest } = await findProject(io.cwd)
    const changes = await generateModule(root, manifest, moduleName, Boolean(values['dry-run']))
    const conflicts = changes.filter((change) => change.type === 'conflict')
    return {
      code: conflicts.length > 0 ? ExitCode.conflict : ExitCode.ok,
      changes,
      errors: conflicts.map((change) => `conflict ${change.path}: ${change.reason}`),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isUsage = error instanceof UsageError || isParseArgsError(error)
    return {
      code: isUsage ? ExitCode.usage : ExitCode.unexpected,
      changes: [],
      errors: [message],
    }
  }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS')
  )
}
