import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import {
  type EditedConflict,
  generateBuildingBlock,
  generateController,
  generateModule,
  parseList,
  parseTarget,
  validateModuleName,
  validateName,
} from './generate.js'
import { type CliIo, DependencyConflictError, DriftError, ExitCode, UsageError } from './io.js'
import type { PlannedChange } from './plan.js'
import { APPLY_RACE_REASON, findProject } from './project.js'
import type { BuildingBlock } from './render.js'
import { runTypecheck } from './verify.js'

const usage = `kivo <command>

Commands:
  generate module <name>   Generate a module (alias: g)
  generate port <module>/<name>
  generate use-case <module>/<name> [--uses <port>[,<port>]]
  generate adapter <module>/<name> [--port <port>]
  generate controller <module>

Options:
  --dry-run  Print the plan, write nothing
  --verify   Run the project typecheck after applying (exit 5 on failure)
  --force    Overwrite edited generated files after confirmation
  --yes      Skip the --force confirmation
  --json     Print { ok, code, changes, errors } as JSON
  --help     Show this help
`

type Result = {
  code: number
  changes: PlannedChange[]
  errors: string[]
  help?: boolean
  diffsShown?: boolean
  snippet?: string
}

type Request =
  | { kind: 'module' | 'controller'; name: string }
  | { kind: 'port' | 'use-case' | 'adapter'; block: BuildingBlock }

const options = {
  'dry-run': { type: 'boolean' },
  force: { type: 'boolean' },
  yes: { type: 'boolean' },
  json: { type: 'boolean' },
  verify: { type: 'boolean' },
  uses: { type: 'string' },
  port: { type: 'string' },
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
      `${JSON.stringify({ ok: result.code === ExitCode.ok, code: result.code, changes: result.changes, errors: result.errors, ...(result.snippet ? { snippet: result.snippet } : {}) }, null, 2)}\n`,
    )
    return result.code
  }
  if (result.help) io.stdout.write(usage)
  for (const change of result.changes) {
    io.stdout.write(
      change.type === 'conflict'
        ? `conflict ${change.path}: ${change.reason}\n${change.diff && !result.diffsShown ? `${change.diff}\n` : ''}`
        : `${change.type} ${change.path}\n`,
    )
  }
  if (result.snippet) {
    io.stdout.write(
      `\nModule has edits, not rewired. Add the import and chain the route onto the module's Hono instance:\n${result.snippet}\n`,
    )
  }
  for (const error of result.errors) {
    if (!error.startsWith('conflict ')) io.stderr.write(`error: ${error}\n`)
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
    if (
      kind !== 'module' &&
      kind !== 'controller' &&
      kind !== 'port' &&
      kind !== 'use-case' &&
      kind !== 'adapter'
    ) {
      throw new UsageError(
        'unknown or missing generator (expected: module, controller, port, use-case, adapter)',
      )
    }
    if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
    if (values.uses !== undefined && kind !== 'use-case') {
      throw new UsageError('--uses is only valid for use-case')
    }
    if (values.port !== undefined && kind !== 'adapter') {
      throw new UsageError('--port is only valid for adapter')
    }
    const request: Request =
      kind === 'module' || kind === 'controller'
        ? ({ kind, name: validateModuleName(name) } as const)
        : ({
            kind,
            block: buildBlock(
              kind,
              parseTarget(kind, name),
              parseList('port', values.uses),
              values.port === undefined ? null : validateName('port', values.port),
            ),
          } as const)
    const { root, manifest } = await findProject(io.cwd)
    const notes: string[] = []
    const state = { diffsShown: false }
    const generateOptions = {
      dryRun: Boolean(values['dry-run']),
      force: Boolean(values.force),
      confirm: (edited: EditedConflict[]) =>
        confirmOverwrite(edited, Boolean(values.yes), Boolean(values.json), io, notes, state),
    }
    let snippet: string | undefined
    let changes: PlannedChange[]
    if ('block' in request) {
      changes = await generateBuildingBlock(root, manifest, request.block, generateOptions, io)
    } else if (request.kind === 'module') {
      changes = await generateModule(root, manifest, request.name, generateOptions, io)
    } else {
      const generated = await generateController(root, manifest, request.name, generateOptions, io)
      changes = generated.changes
      snippet = generated.snippet
    }
    const conflicts = changes.filter((change) => change.type === 'conflict')
    const errors = [
      ...conflicts.map((change) => `conflict ${change.path}: ${change.reason}`),
      ...notes,
    ]
    if (conflicts.length > 0) {
      if (
        values.force &&
        conflicts.some((change) => !change.edited && change.reason !== APPLY_RACE_REASON)
      ) {
        errors.push(
          '--force only applies to kivo-generated edited files; unmanaged files block it and are never overwritten',
        )
      }
      if (values.yes && !values.force) {
        errors.push('use --force --yes to overwrite edited generated files')
      }
      return { code: ExitCode.conflict, changes, errors, diffsShown: state.diffsShown }
    }
    if (values.verify && !values['dry-run']) {
      const failed = await runTypecheck(root, io)
      if (failed) return { code: ExitCode.verify, changes, errors: [failed] }
    }
    return { code: ExitCode.ok, changes, errors, snippet }
  } catch (error) {
    return failure(error)
  }
}

async function confirmOverwrite(
  edited: EditedConflict[],
  yes: boolean,
  json: boolean,
  io: CliIo,
  notes: string[],
  state: { diffsShown: boolean },
): Promise<boolean> {
  if (json && !yes) {
    notes.push('--json requires --yes to confirm overwrites')
    return false
  }
  if (!yes && (!io.isTTY || !io.stdin)) {
    notes.push('--force needs confirmation: run in a TTY or pass --yes')
    return false
  }
  if (!json) {
    for (const change of edited) io.stdout.write(`${change.diff}\n`)
    state.diffsShown = true
  }
  if (yes || !io.stdin) return true
  const prompt = json ? io.stderr : io.stdout
  const rl = createInterface({ input: io.stdin })
  try {
    prompt.write(`Overwrite ${edited.length} file(s)? [y/N] `)
    const line = await rl[Symbol.asyncIterator]().next()
    return !line.done && /^y(es)?$/i.test(line.value.trim())
  } finally {
    rl.close()
  }
}

function failure(error: unknown): Result {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof DriftError) return { code: ExitCode.drift, changes: [], errors: [message] }
  if (error instanceof DependencyConflictError) {
    return { code: ExitCode.conflict, changes: [], errors: [message] }
  }
  const isUsage = error instanceof UsageError || isParseArgsError(error)
  return { code: isUsage ? ExitCode.usage : ExitCode.unexpected, changes: [], errors: [message] }
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS')
  )
}

function buildBlock(
  kind: 'port' | 'use-case' | 'adapter',
  target: { module: string; name: string },
  uses: string[],
  port: string | null,
): BuildingBlock {
  if (kind === 'port') return { kind, ...target }
  if (kind === 'use-case') return { kind, ...target, uses }
  return { kind, ...target, port }
}
