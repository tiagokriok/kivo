import { capabilities, type Provider } from './capabilities.js'
import type { Manifest } from './manifest.js'

export const AGENTS_PATH = 'AGENTS.md'
export const CLAUDE_PATH = 'CLAUDE.md'
export const AGENTS_IMPORT = `@${AGENTS_PATH}`

// Claude Code reads AGENTS.md by itself only when no CLAUDE.md exists in the project or above it.
export const claudeMd = () => `${AGENTS_IMPORT}\n`

const runtimeNames: Record<Manifest['runtime'], string> = {
  'cloudflare-workers': 'Workers',
  node: 'Node',
}

function providerNote({ runtimes, requires }: Provider): string {
  const [only, ...others] = runtimes
  const notes = [
    ...(only && others.length === 0 ? [`${runtimeNames[only]} only`] : []),
    ...(requires?.capabilities
      ? [`needs ${requires.capabilities.map((name) => `\`${name}\``).join(' and ')}`]
      : []),
  ]
  return notes.length > 0 ? ` (${notes.join(', ')})` : ''
}

const capabilityList = () =>
  Object.entries(capabilities)
    .map(([name, { providers }]) => {
      const choices = Object.entries(providers).map(
        ([provider, definition]) => `\`${provider}\`${providerNote(definition)}`,
      )
      return `- \`${name}\`: ${choices.join(', ')}`
    })
    .join('\n')

// The same text for every project. What a project has installed is in its manifest, so neither
// `kivo add` nor `kivo set runtime` has to touch a file that people write their own notes in.
// Lists instead of tables: Biome formats Markdown and would realign a table.
export const agentsMd = () => `# Guide for coding agents

This project was created with [Kivo](https://github.com/tiagokriok/kivo), a CLI that generates Hono and TypeScript code. Create the kinds of files listed here with the CLI, not by hand: it also writes their tests, registers them and records them in \`.kivo/manifest.json\`. Then edit what it wrote. The code belongs to this project and has no dependency on Kivo.

## Run the CLI

In this guide \`kivo\` stands for \`npx --yes @kivojs/cli@<version>\`, where \`<version>\` is the \`kivo\` field of \`.kivo/manifest.json\`. A newer version would also bring newer templates. If a \`kivo\` command is installed, use that. If neither runs, tell the user before you write such a file by hand.

- \`--dry-run\` prints the plan and writes nothing.
- \`--json\` prints one object with \`ok\`, \`code\`, \`changes\`, \`errors\`, \`hints\` and \`warnings\`. It includes the contents of every file, so the plain output is shorter.
- \`kivo --help\` lists every command and flag.
- \`generate\` and \`add\` install nothing and leave \`package.json\` and \`wrangler.jsonc\` alone. Do the steps they print, such as \`install: ...\` or a binding to add.

## Generate code

Names are literal: \`products\` is served at \`/products\`.

- Feature with routes, use cases and storage: \`kivo g resource products --entity product --crud\`. Add \`--adapter db\` to store it in the database (needs \`db\`) and \`--protected\` to require a signed-in user (needs \`auth\`).
- Empty module: \`kivo g module billing\`
- Port in a module: \`kivo g port billing/payment-gateway\`
- Use case: \`kivo g use-case billing/charge-customer --uses payment-gateway\`
- Adapter for a port: \`kivo g adapter billing/stripe-gateway --port payment-gateway\`
- Controller of a module: \`kivo g controller billing\`
- Queue job (needs \`queue\`): \`kivo g job send-welcome\`
- Cron task (needs \`scheduler\`): \`kivo g schedule cleanup --cron "0 * * * *"\`
- Event listener (needs \`events\`): \`kivo g listener user-created\`
- Client for an external API (needs \`http\`): \`kivo g http-client github --base-url https://api.github.com\`
- WebSocket (needs \`websocket\`): \`kivo g websocket chat\`
- MCP tool (needs \`mcp\`): \`kivo g mcp-tool lookup-order\`
- Delete a module: \`kivo remove module billing\`

## Add a capability

\`kivo add <capability> --provider <provider>\`, for example \`kivo add queue --provider memory\`. The manifest has the installed ones under \`capabilities\` and the \`runtime\` of the project.

${capabilityList()}

Code in \`src/modules\` depends on the ports in \`src/shared/ports\`, not on a provider. Running \`kivo add\` with another provider swaps it.

## Files Kivo manages

- \`src/**/*.generated.ts\` and \`.kivo/manifest.json\`: never edit them. Kivo writes them again.
- Other paths under \`files\` in the manifest: edit them as needed, but don't delete or rename them by hand.
- Everything else, this file included, belongs to the project. Only \`kivo update\` proposes changes to the files \`kivo create\` wrote.

## When a command stops

- Exit 2, wrong usage: the message says what is missing, often as \`Run: kivo add ...\`.
- Exit 3, \`file was edited since kivo generated it\`: the command needs to change a file that has edits, and it wrote nothing. Show the user the printed diff and ask before using \`--force\`, which replaces every edited file the command renders. To go on, commit first, run it again with \`--force --yes\`, then put the edits back from \`git diff\`.
- Exit 3, \`file exists and is not managed by kivo\`: move that file or pick another name. \`--force\` does not replace it.
- Exit 4, a file in the manifest is missing: restore it with \`git checkout\`, then run the command again.
- \`kivo update\` moves the project to newer templates, with \`npx --yes @kivojs/cli@latest update\` on a clean git tree. Run it only when asked. On exit 3 it has applied the rest. Resolve the \`<<<<<<< yours\` markers in every file it lists, keeping both changes where possible. A file listed with a diff instead was left as it was: apply that diff by hand.

## Before you finish

Run the \`typecheck\` and \`test\` scripts of \`package.json\`, then \`biome check .\`.

## About this project

<!-- Notes for agents about this project go here. \`kivo update\` keeps them. -->
`
