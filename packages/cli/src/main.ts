import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { addCapability, promptProvider, requireCapability } from './add.js'
import { createMain } from './create.js'
import {
  DEPLOY_EDITED_REASON,
  type EditedConflict,
  type GenerateOptions,
  generateBuildingBlock,
  generateController,
  generateModule,
  generateResource,
  parseList,
  parseTarget,
  type ResourceInput,
  removeModule,
  validateEntityName,
  validateModuleName,
  validateName,
} from './generate.js'
import { generateHttpClient, validateHttpClientName } from './generate-http-client.js'
import { generateJob } from './generate-job.js'
import { generateListener } from './generate-listener.js'
import { generateMcpTool, validateMcpToolName } from './generate-mcp-tool.js'
import { generateSchedule } from './generate-schedule.js'
import { generateWebsocket, validateWebsocketName } from './generate-websocket.js'
import { type CliIo, DependencyConflictError, DriftError, ExitCode, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { APPLY_RACE_REASON, findProject } from './project.js'
import type { BuildingBlock } from './render.js'
import { setRuntime } from './runtime.js'
import { parseAdapter, parseRuntime, parseValidation, setValidation } from './set.js'
import { updateProject } from './update.js'
import { runTypecheck } from './verify.js'
import { cliVersion } from './version.js'

const usage = `kivo <command>

Commands:
  create <name>            Create a project (same as create-kivo)
  generate module <name>   Generate a module (alias: g)
  generate port <module>/<name>
  generate use-case <module>/<name> [--uses <port>[,<port>]]
  generate adapter <module>/<name> [--port <port>]
  generate controller <module>
  generate listener <event>   (requires events: kivo add events --provider memory)
  generate job <name>   (requires queue: kivo add queue --provider memory)
  generate schedule <name> --cron "<expr>"   (requires scheduler: kivo add scheduler --provider native)
  generate http-client <name> --base-url <url>   (requires http: kivo add http --provider fetch)
  generate websocket <name> [--protected]   (requires websocket: kivo add websocket --provider hono; --protected requires auth)
  generate resource <name> [--entity <name>] [--validation <zod|none>] [--no-tests] [--crud] [--adapter <memory|db>] [--protected]
  generate mcp-tool <name>   (requires mcp: kivo add mcp --provider hono)
  remove module <name>     Delete a generated module (edited files need --force)
  set validation <zod|none>
  set runtime <cloudflare-workers|node>   (edited generated files need --force)
  add <capability> [--provider <name>]   (capabilities: cors, config, logger [console, pino: node only], auth [clerk, workos, better-auth: requires db], rate-limit, db [drizzle-sqlite, drizzle-postgres, prisma: node only, drizzle-d1: workers only, requires config], cache [memory, kv: workers only, redis: node only, requires config], mail [resend, smtp: node only, requires config], storage [s3, r2-binding: workers only, fs: node only, requires config], events [memory], queue [memory, cloudflare-queues: workers only, bullmq: node only, requires config], scheduler [native], resilience [native], http [fetch: requires config], telemetry [otel, requires config], ai [anthropic, workers-ai: workers only, requires config], websocket [hono, durable-objects: workers only], mcp [hono: requires config], deploy [docker: node only])

  update [--allow-dirty]   Bring the project to the templates and package versions of this kivo. Run the latest with npx @kivojs/cli@latest update

Options:
  --dry-run  Print the plan, write nothing
  --verify   Run the project typecheck after applying (exit 5 on failure)
  --force    Overwrite edited generated files after confirmation
  --yes      Skip the --force confirmation
  --json     Print { ok, code, changes, errors } as JSON
  --help     Show this help
  --version  Print the version
`

type Result = {
  code: number
  changes: PlannedChange[]
  errors: string[]
  help?: boolean
  diffsShown?: boolean
  changedOnly?: boolean
  snippet?: string
  message?: string
  hints?: string[]
  warnings?: string[]
}

type Request =
  | { kind: 'module' | 'controller' | 'listener' | 'job' | 'mcp-tool'; name: string }
  | { kind: 'websocket'; name: string; protected: boolean | undefined }
  | { kind: 'schedule'; name: string; cron: string | undefined }
  | { kind: 'http-client'; name: string; baseUrl: string | undefined }
  | { kind: 'resource'; name: string; input: ResourceInput }
  | { kind: 'port' | 'use-case' | 'adapter'; block: BuildingBlock }

const options = {
  'dry-run': { type: 'boolean' },
  force: { type: 'boolean' },
  yes: { type: 'boolean' },
  json: { type: 'boolean' },
  verify: { type: 'boolean' },
  uses: { type: 'string' },
  port: { type: 'string' },
  entity: { type: 'string' },
  validation: { type: 'string' },
  provider: { type: 'string' },
  cron: { type: 'string' },
  'base-url': { type: 'string' },
  'no-tests': { type: 'boolean' },
  crud: { type: 'boolean' },
  adapter: { type: 'string' },
  protected: { type: 'boolean' },
  'allow-dirty': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const

export async function main(argv: string[], io: CliIo): Promise<number> {
  if (argv[0] === 'create') return createMain(argv.slice(1), io, 'kivo create')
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
      `${JSON.stringify({ ok: result.code === ExitCode.ok, code: result.code, changes: result.changes, errors: result.errors, ...(result.snippet ? { snippet: result.snippet } : {}), ...(result.hints?.length ? { hints: result.hints } : {}), ...(result.warnings?.length ? { warnings: result.warnings } : {}) }, null, 2)}\n`,
    )
    return result.code
  }
  if (result.help) io.stdout.write(usage)
  if (result.message) io.stdout.write(`${result.message}\n`)
  for (const hint of result.hints ?? []) io.stdout.write(`${hint}\n`)
  for (const warning of result.warnings ?? []) io.stderr.write(`warning: ${warning}\n`)
  for (const change of result.changes) {
    if (result.changedOnly && (change.type === 'skip' || change.type === 'keep')) continue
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

type Parsed = ReturnType<typeof parse>

type Handler = (parsed: Parsed, io: CliIo) => Promise<Result>

const handlers: Record<string, Handler> = {
  generate: (parsed, io) => runGenerator(parsed, io, 'generate'),
  g: (parsed, io) => runGenerator(parsed, io, 'generate'),
  remove: (parsed, io) => runGenerator(parsed, io, 'remove'),
  set: runSet,
  add: runAdd,
  update: runUpdate,
}

async function run(parsed: Parsed, io: CliIo): Promise<Result> {
  try {
    if (parsed.values.help) return { code: ExitCode.ok, changes: [], errors: [], help: true }
    if (parsed.values.version) {
      return { code: ExitCode.ok, changes: [], errors: [], message: await cliVersion() }
    }
    const command = parsed.positionals[0]
    const handler = command === undefined ? undefined : handlers[command]
    if (!handler) throw new UsageError('unknown or missing command')
    if (parsed.values['allow-dirty'] !== undefined && command !== 'update') {
      throw new UsageError('--allow-dirty is only valid for update')
    }
    return await handler(parsed, io)
  } catch (error) {
    return failure(error)
  }
}

async function runGenerator(
  parsed: Parsed,
  io: CliIo,
  action: 'generate' | 'remove',
): Promise<Result> {
  const { values, positionals } = parsed
  const [, kind, name, ...extra] = positionals
  if (action === 'remove' && kind !== 'module') {
    throw new UsageError('unknown or missing target (expected: module)')
  }
  if (
    kind !== 'module' &&
    kind !== 'controller' &&
    kind !== 'listener' &&
    kind !== 'job' &&
    kind !== 'schedule' &&
    kind !== 'http-client' &&
    kind !== 'websocket' &&
    kind !== 'mcp-tool' &&
    kind !== 'resource' &&
    kind !== 'port' &&
    kind !== 'use-case' &&
    kind !== 'adapter'
  ) {
    throw new UsageError(
      'unknown or missing generator (expected: module, controller, listener, job, schedule, http-client, resource, port, use-case, adapter, websocket, mcp-tool)',
    )
  }
  if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
  if (values.uses !== undefined && kind !== 'use-case') {
    throw new UsageError('--uses is only valid for use-case')
  }
  if (values.provider !== undefined) throw new UsageError('--provider is only valid for add')
  if (values.cron !== undefined && kind !== 'schedule') {
    throw new UsageError('--cron is only valid for schedule')
  }
  if (values['base-url'] !== undefined && kind !== 'http-client') {
    throw new UsageError('--base-url is only valid for http-client')
  }
  if (values.port !== undefined && kind !== 'adapter') {
    throw new UsageError('--port is only valid for adapter')
  }
  if (kind !== 'resource') {
    for (const flag of ['entity', 'validation', 'no-tests', 'crud', 'adapter'] as const) {
      if (values[flag] !== undefined) throw new UsageError(`--${flag} is only valid for resource`)
    }
  }
  if (kind !== 'resource' && kind !== 'websocket' && values.protected !== undefined) {
    throw new UsageError('--protected is only valid for resource and websocket')
  }
  const request: Request =
    kind === 'resource'
      ? {
          kind,
          name: validateModuleName(name),
          input: {
            entity: values.entity === undefined ? undefined : validateEntityName(values.entity),
            validation:
              values.validation === undefined ? undefined : parseValidation(values.validation),
            tests: !values['no-tests'],
            crud: Boolean(values.crud),
            adapter: values.adapter === undefined ? undefined : parseAdapter(values.adapter),
            protected: values.protected ? true : undefined,
          },
        }
      : kind === 'websocket'
        ? ({
            kind,
            name: validateWebsocketName(name),
            protected: values.protected ? true : undefined,
          } as const)
        : kind === 'job'
          ? ({ kind, name: validateName('job', name) } as const)
          : kind === 'mcp-tool'
            ? ({ kind, name: validateMcpToolName(name) } as const)
            : kind === 'listener'
              ? ({ kind, name: validateName('event', name) } as const)
              : kind === 'schedule'
                ? ({ kind, name: validateName('schedule', name), cron: values.cron } as const)
                : kind === 'http-client'
                  ? ({
                      kind,
                      name: validateHttpClientName(name),
                      baseUrl: values['base-url'],
                    } as const)
                  : kind === 'module' || kind === 'controller'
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
  const session = newSession(parsed, io)
  const { changes, snippet, message, hints } = await plan(
    root,
    manifest,
    request,
    action,
    session.options,
    io,
  )
  return conclude(parsed, io, root, session, changes, { snippet, message, hints })
}

function newSession(parsed: Parsed, io: CliIo) {
  const { values } = parsed
  const notes: string[] = []
  const state = { diffsShown: false }
  const options: GenerateOptions = {
    dryRun: Boolean(values['dry-run']),
    force: Boolean(values.force),
    confirm: (edited: EditedConflict[]) =>
      confirmOverwrite(edited, Boolean(values.yes), Boolean(values.json), io, notes, state),
  }
  return { notes, state, options }
}

async function conclude(
  parsed: Parsed,
  io: CliIo,
  root: string,
  { notes, state }: ReturnType<typeof newSession>,
  changes: PlannedChange[],
  extra: { snippet?: string; message?: string; hints?: string[]; warnings?: string[] },
): Promise<Result> {
  const { values } = parsed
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
    return {
      code: ExitCode.conflict,
      changes,
      errors,
      diffsShown: state.diffsShown,
      warnings: extra.warnings,
    }
  }
  if (values.verify && !values['dry-run']) {
    const failed = await runTypecheck(root, io)
    if (failed) return { code: ExitCode.verify, changes, errors: [failed] }
  }
  const outdated = changes.filter(
    (change) => change.type === 'skip' && change.reason === DEPLOY_EDITED_REASON,
  )
  const warnings = [
    ...(extra.warnings ?? []),
    ...outdated.map(
      ({ path }) =>
        `${path} has your edits, so it was not updated for this change. See what kivo would write: kivo add deploy --provider docker --dry-run`,
    ),
  ]
  return { code: ExitCode.ok, changes, errors, ...extra, warnings }
}

async function runAdd(parsed: Parsed, io: CliIo): Promise<Result> {
  const { values, positionals } = parsed
  const [, name, ...extra] = positionals
  if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
  for (const flag of [
    'uses',
    'port',
    'entity',
    'validation',
    'no-tests',
    'crud',
    'adapter',
    'protected',
    'cron',
    'base-url',
  ] as const) {
    if (values[flag] !== undefined) throw new UsageError(`--${flag} is not valid for add`)
  }
  requireCapability(name, io.capabilities)
  const { root, manifest } = await findProject(io.cwd)
  const capability = name as string
  const provider =
    values.provider ??
    (await promptProvider(
      capability,
      manifest.runtime,
      { json: Boolean(values.json), yes: Boolean(values.yes) },
      io,
    ))
  const session = newSession(parsed, io)
  const { changes, message, hints, warnings } = await addCapability(
    root,
    manifest,
    capability,
    provider,
    session.options,
    io,
  )
  return conclude(parsed, io, root, session, changes, { message, hints, warnings })
}

async function runUpdate(parsed: Parsed, io: CliIo): Promise<Result> {
  const { 'dry-run': dryRun, 'allow-dirty': allowDirty, json, ...others } = parsed.values
  const [, ...extra] = parsed.positionals
  if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
  for (const [flag, value] of Object.entries(others)) {
    if (value !== undefined) throw new UsageError(`--${flag} is not valid for update`)
  }
  const { root, manifest } = await findProject(io.cwd)
  const result = await updateProject(
    root,
    manifest,
    { dryRun: Boolean(dryRun), allowDirty: Boolean(allowDirty) },
    io,
  )
  const errors = result.changes
    .filter((change) => change.type === 'conflict')
    .map((change) => `conflict ${change.path}: ${change.reason}`)
  const code = errors.length > 0 ? ExitCode.conflict : ExitCode.ok
  return { ...result, code, errors, changedOnly: true }
}

async function plan(
  root: string,
  manifest: Manifest,
  request: Request,
  action: 'generate' | 'remove',
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; snippet?: string; message?: string; hints?: string[] }> {
  if ('block' in request) {
    return { changes: await generateBuildingBlock(root, manifest, request.block, options, io) }
  }
  if (request.kind === 'resource') {
    return generateResource(root, manifest, request.name, request.input, options, io)
  }
  if (request.kind === 'schedule') {
    return generateSchedule(root, manifest, request.name, request.cron, options, io)
  }
  if (request.kind === 'http-client') {
    return generateHttpClient(root, manifest, request.name, request.baseUrl, options, io)
  }
  if (request.kind === 'websocket') {
    return generateWebsocket(root, manifest, request.name, request.protected, options, io)
  }
  if (request.kind === 'mcp-tool') {
    return { changes: await generateMcpTool(root, manifest, request.name, options, io) }
  }
  if (request.kind === 'listener') {
    return { changes: await generateListener(root, manifest, request.name, options, io) }
  }
  if (request.kind === 'job') {
    return { changes: await generateJob(root, manifest, request.name, options, io) }
  }
  if (request.kind === 'controller') {
    return generateController(root, manifest, request.name, options, io)
  }
  if (action === 'remove') {
    return removeModule(root, manifest, request.name, options, io)
  }
  return { changes: await generateModule(root, manifest, request.name, options, io) }
}

async function runSet(parsed: Parsed, io: CliIo): Promise<Result> {
  const { values, positionals } = parsed
  const [, kind, value, ...extra] = positionals
  if (kind !== 'validation' && kind !== 'runtime') {
    throw new UsageError('unknown or missing setting (expected: validation, runtime)')
  }
  if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
  const invalid = [
    'verify',
    ...(kind === 'validation' ? ['force'] : []),
    'uses',
    'port',
    'entity',
    'validation',
    'provider',
    'no-tests',
    'crud',
    'adapter',
    'protected',
    'cron',
    'base-url',
  ] as const
  for (const flag of invalid) {
    if (values[flag as keyof typeof values] !== undefined) {
      throw new UsageError(`--${flag} is not valid for set`)
    }
  }
  if (kind === 'runtime') {
    const runtime = parseRuntime(value)
    const { root, manifest } = await findProject(io.cwd)
    const session = newSession(parsed, io)
    const { changes, message, hints, warnings } = await setRuntime(
      root,
      manifest,
      runtime,
      session.options,
      io,
    )
    return conclude(parsed, io, root, session, changes, { message, hints, warnings })
  }
  const validation = parseValidation(value)
  const { root, manifest } = await findProject(io.cwd)
  const { changes, message } = await setValidation(
    root,
    manifest,
    validation,
    Boolean(values['dry-run']),
    io,
  )
  return { code: ExitCode.ok, changes, errors: [], message }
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
