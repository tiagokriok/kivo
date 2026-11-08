import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type CliIo, ExitCode, type Manifest, UsageError } from '@tiagokriok/kivo'
import { renderStarter } from './templates.js'

const usage = `create-kivo <name> [options]

Options:
  --yes           Accept defaults
  --skip-install  Do not install dependencies
  --skip-git      Do not initialize git
  --help          Show this help
`

const validName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export async function main(argv: string[], io: CliIo): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        yes: { type: 'boolean' },
        'skip-install': { type: 'boolean' },
        'skip-git': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    })

    if (values.help) {
      io.stdout.write(usage)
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

    const manifest = {
      version: 1,
      runtime: 'cloudflare-workers',
      validation: 'zod',
      modules: {},
      files: {},
    } satisfies Manifest

    try {
      for (const [path, contents] of Object.entries(renderStarter({ name, manifest }))) {
        const file = join(target, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, contents)
      }
    } catch (error) {
      await removeWritten(target, targetExisted)
      throw error
    }

    if (!values['skip-install'] || !values['skip-git']) {
      io.stderr.write('warning: install and git init are not implemented yet, skipped\n')
    }
    io.stdout.write(`Created ${name}\n`)
    return ExitCode.ok
  } catch (error) {
    if (error instanceof UsageError || isParseArgsError(error)) {
      io.stderr.write(`error: ${(error as Error).message}\n\n${usage}`)
      return ExitCode.usage
    }
    io.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return ExitCode.unexpected
  }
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
