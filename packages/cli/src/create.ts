import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { type CliIo, type Exec, ExitCode, UsageError } from './io.js'
import { type Manifest, manifestSchema, runtimes } from './manifest.js'
import { renderStarter } from './templates.js'
import { cliVersion } from './version.js'

const usage = (program: string) => `${program} <name> [options]

Options:
  --package-manager <pm>  npm | pnpm | yarn | bun (default: from user agent, else npm)
  --validation <lib>      zod | none (default: zod)
  --runtime <runtime>     cloudflare-workers | node (default: cloudflare-workers)
  --yes                   Accept defaults
  --skip-install          Do not install dependencies
  --skip-git              Do not initialize git
  --help                  Show this help
  --version               Print the version
`

const packageManagers = z.enum(['npm', 'pnpm', 'yarn', 'bun'])
const validations = manifestSchema.shape.validation
const defaultValidation = 'zod'
const defaultRuntime = 'cloudflare-workers'
const maxAttempts = 3

class AnswerError extends Error {}

const validName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export async function createMain(
  argv: string[],
  io: CliIo,
  program = 'create-kivo',
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'package-manager': { type: 'string' },
        validation: { type: 'string' },
        runtime: { type: 'string' },
        yes: { type: 'boolean' },
        'skip-install': { type: 'boolean' },
        'skip-git': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    })

    if (values.help) {
      io.stdout.write(usage(program))
      return ExitCode.ok
    }
    if (values.version) {
      io.stdout.write(`${await cliVersion()}\n`)
      return ExitCode.ok
    }

    const [name, ...extra] = positionals
    if (!name) throw new UsageError('missing project name')
    if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(' ')}`)
    if (!validName.test(name)) {
      throw new UsageError(
        `invalid project name "${name}": 1-63 chars, lowercase letters, digits and -, no leading or trailing -`,
      )
    }

    const target = resolve(io.cwd, name)
    const targetExisted = await assertEmptyTarget(target, name)

    const flagPackageManager = parseChoice(
      packageManagers,
      values['package-manager'],
      '--package-manager',
    )
    const flagValidation = parseChoice(validations, values.validation, '--validation')
    const flagRuntime = parseChoice(runtimes, values.runtime, '--runtime')
    const defaultPackageManager =
      packageManagers.safeParse(io.env?.npm_config_user_agent?.split('/')[0]).data ?? 'npm'

    let packageManager = flagPackageManager ?? defaultPackageManager
    let validation = flagValidation ?? defaultValidation
    let runtime = flagRuntime ?? defaultRuntime
    if (
      io.isTTY &&
      !values.yes &&
      io.stdin &&
      (!flagPackageManager || !flagValidation || !flagRuntime)
    ) {
      const rl = createInterface({ input: io.stdin })
      const lines = rl[Symbol.asyncIterator]()
      const ask = async <T extends z.ZodEnum>(
        schema: T,
        question: string,
        fallback: z.infer<T>,
      ): Promise<z.infer<T>> => {
        const choices = schema.options.join('/')
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          io.stdout.write(`${question} (${choices}) [${fallback}]: `)
          const line = await lines.next()
          const answer = line.done ? '' : line.value.trim()
          if (answer === '') return fallback
          const parsed = schema.safeParse(answer)
          if (parsed.success) return parsed.data
          io.stderr.write(`invalid ${question} "${answer}": expected ${choices}\n`)
        }
        throw new AnswerError(`no valid ${question} after ${maxAttempts} attempts`)
      }
      try {
        if (!flagPackageManager) {
          packageManager = await ask(packageManagers, 'Package manager', defaultPackageManager)
        }
        if (!flagValidation) validation = await ask(validations, 'Validation', defaultValidation)
        if (!flagRuntime) runtime = await ask(runtimes, 'Runtime', defaultRuntime)
      } finally {
        rl.close()
      }
    }

    const manifest = {
      version: 1,
      kivo: await cliVersion(),
      runtime,
      validation,
      modules: {},
      capabilities: {},
      files: {},
      jobs: [],
      schedules: [],
      listeners: [],
      httpClients: [],
      websockets: [],
      mcpTools: [],
    } satisfies Manifest

    try {
      for (const [path, contents] of Object.entries(
        renderStarter({ name, manifest, packageManager }),
      )) {
        const file = join(target, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, contents)
      }
    } catch (error) {
      await removeWritten(target, targetExisted)
      throw error
    }

    if (io.exec) {
      if (!values['skip-install']) {
        const installed = await io.exec(packageManager, ['install'], {
          cwd: target,
          inherit: true,
        })
        if (installed.code !== 0) {
          io.stderr.write(`warning: ${packageManager} install failed, run it manually\n`)
        }
      }
      if (!values['skip-git']) await initGit(io.exec, target, io)
    }
    io.stdout.write(`Created ${name}\n`)
    return ExitCode.ok
  } catch (error) {
    if (error instanceof AnswerError) {
      io.stderr.write(`error: ${error.message}\n`)
      return ExitCode.usage
    }
    if (error instanceof UsageError || isParseArgsError(error)) {
      io.stderr.write(`error: ${(error as Error).message}\n\n${usage(program)}`)
      return ExitCode.usage
    }
    io.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return ExitCode.unexpected
  }
}

async function initGit(exec: Exec, cwd: string, io: CliIo): Promise<void> {
  const inside = await exec('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd,
    quiet: true,
  })
  if (inside.code === 0) {
    io.stdout.write('Inside an existing git repository, skipping git init\n')
    return
  }
  const init = await exec('git', ['init'], { cwd, quiet: true })
  if (init.code !== 0) {
    io.stderr.write('warning: git init failed, skipped\n')
    return
  }
  const name = await exec('git', ['config', 'user.name'], { cwd })
  const email = await exec('git', ['config', 'user.email'], { cwd })
  if (name.code !== 0 || !name.stdout.trim() || email.code !== 0 || !email.stdout.trim()) {
    io.stderr.write('warning: git user.name/user.email not set, skipped initial commit\n')
    return
  }
  await exec('git', ['add', '-A'], { cwd })
  const commit = await exec('git', ['commit', '-m', 'chore: initial commit from create-kivo'], {
    cwd,
  })
  if (commit.code !== 0) io.stderr.write('warning: initial commit failed\n')
}

function parseChoice<T extends z.ZodEnum>(
  schema: T,
  value: string | undefined,
  label: string,
): z.infer<T> | undefined {
  if (value === undefined) return undefined
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new UsageError(`invalid ${label} "${value}": expected ${schema.options.join(' | ')}`)
  }
  return parsed.data
}

function isParseArgsError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS')
  )
}

async function assertEmptyTarget(target: string, name: string): Promise<boolean> {
  let entries: string[]
  try {
    entries = await readdir(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return false
    if (code === 'ENOTDIR')
      throw new UsageError(`target "${name}" already exists and is not a directory`)
    throw error
  }
  if (entries.length > 0) {
    throw new UsageError(`target "${name}" already exists and is not empty`)
  }
  return true
}

async function removeWritten(target: string, targetExisted: boolean): Promise<void> {
  if (!targetExisted) {
    await rm(target, { recursive: true, force: true })
    return
  }
  for (const entry of await readdir(target)) {
    await rm(join(target, entry), { recursive: true, force: true })
  }
}
