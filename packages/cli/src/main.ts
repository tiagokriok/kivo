import { type CliIo, ExitCode } from './io.js'

const usage = `kivo <command>

Commands:
  (none yet)

Options:
  --help  Show this help
`

export async function main(argv: string[], io: CliIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout.write(usage)
    return ExitCode.ok
  }
  io.stderr.write(`${usage}\nerror: unknown or missing command\n`)
  return ExitCode.usage
}
