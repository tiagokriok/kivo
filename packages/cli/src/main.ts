import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { type EditedConflict, generateModule, validateModuleName } from './generate.js'
import { type CliIo, ConflictError, DriftError, ExitCode, UsageError } from './io.js'
import type { PlannedChange } from './plan.js'
import { findProject } from './project.js'
import { runTypecheck } from './verify.js'

const usage = `kivo <command>

Commands:
  generate module <name>   Generate a module (alias: g)

Options:
  --dry-run  Print the plan, write nothing
  --verify   Run the project typecheck after applying (exit 5 on failure)
  --force    Overwrite edited generated files after confirmation
  --yes      Skip the --force confirmation
  --json     Print { ok, code, changes, errors } as JSON
  --help     Show this help
`

type Result = { code: number; changes: PlannedChange[]; errors: string[]; help?: boolean }

const options = {
  'dry-run': { type: 'boolean' },
  force: { type: 'boolean' },
  yes: { type: 'boolean' },
  json: { type: 'boolean' },
  verify: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const

export async function main(argv: string[], io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parse> | undefined
  let parseError: unknown
  try {
    parsed = parse(argv)
  } catch (error) {
    parseError = error
  }
  const json = parsed ? Boolean(parsed.values.json) : argv.includes('--json')
  const result = parsed ? await run(parsed, io) : failure(parseError)
  if (json) {
    io.stdout.write(
      `${JSON.stringify({ ok: result.code === ExitCode.ok, code: result.code, changes: result.changes, errors: result.errors }, null, 2)}\n`,
    )
    return result.code
  }
  if (result.help) io.stdout.write(usage)
  for (const change of result.changes) {
    io.stdout.write(
      change.type === 'conflict'
        ? `conflict ${change.path}: ${change.reason}\n${change.diff ? `${change.diff}\n` : ''}`
        : `${change.type} ${change.path}\n`,
    )
  }
  if (!result.changes.some((change) => change.type === 'conflict')) {
    for (const error of result.errors) io.stderr.write(`error: ${error}\n`)
  }
  if (result.code === ExitCode.usage) io.stderr.write(`\n${usage}`)
  return result.code
}

function parse(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options })
}

async function run(parsed: ReturnType<typeof parse>, io: CliIo): Promise<Result> {
  const { values, positionals } = parsed
  try {
    if (values.help) return { code: ExitCode.ok, changes: [], errors: [], help: true }
    const [command, kind, name, ...extra] = positionals
    if (command !== 'generate' && command !== 'g') {
      throw new UsageError('unknown or missing command')
    }
    if (kind !== 'module') throw new UsageError('unknown or missing generator (expected: module)')
    if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
    const moduleName = validateModuleName(name)
    const { root, manifest } = await findProject(io.cwd)
    const changes = await generateModule(
      root,
      manifest,
      moduleName,
      {
        dryRun: Boolean(values['dry-run']),
        force: Boolean(values.force),
        confirm: (edited) => confirmOverwrite(edited, Boolean(values.yes), io),
      },
      io,
    )
    const conflicts = changes.filter((change) => change.type === 'conflict')
    const errors = conflicts.map((change) => `conflict ${change.path}: ${change.reason}`)
    if (conflicts.length > 0) return { code: ExitCode.conflict, changes, errors }
    if (values.verify && !values['dry-run']) {
      const failed = await runTypecheck(root, io)
      if (failed) return { code: ExitCode.verify, changes, errors: [failed] }
    }
    return { code: ExitCode.ok, changes, errors }
  } catch (error) {
    return failure(error)
  }
}

async function confirmOverwrite(
  edited: EditedConflict[],
  yes: boolean,
  io: CliIo,
): Promise<boolean> {
  for (const change of edited) io.stdout.write(`${change.diff}\n`)
  if (yes) return true
  if (!io.isTTY || !io.stdin) {
    throw new ConflictError('--force needs confirmation: run in a TTY or pass --yes')
  }
  const rl = createInterface({ input: io.stdin })
  try {
    io.stdout.write(`Overwrite ${edited.length} file(s)? [y/N] `)
    const line = await rl[Symbol.asyncIterator]().next()
    return !line.done && /^y(es)?$/i.test(line.value.trim())
  } finally {
    rl.close()
  }
}

function failure(error: unknown): Result {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof ConflictError) {
    return { code: ExitCode.conflict, changes: [], errors: [message] }
  }
  if (error instanceof DriftError) return { code: ExitCode.drift, changes: [], errors: [message] }
  const isUsage = error instanceof UsageError || isParseArgsError(error)
  return { code: isUsage ? ExitCode.usage : ExitCode.unexpected, changes: [], errors: [message] }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS')
  )
}
