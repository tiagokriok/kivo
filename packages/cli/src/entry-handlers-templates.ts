import type { Manifest } from './manifest.js'

export const HANDLERS_PATH = 'src/handlers.generated.ts'
export const WORKERS_ENTRY_PATH = 'src/index.ts'

export type EntryHandlerName = 'queue' | 'scheduled'

export type EntryHandlerSnippet = {
  handler: EntryHandlerName
  imports: string[]
  expression: string
}

const HANDLER_ORDER: EntryHandlerName[] = ['queue', 'scheduled']

const importPath = (line: string) => /from '([^']+)'/.exec(line)?.[1] ?? line

export const workersEntryFile = () => `import { handlers } from './handlers.generated'

export default handlers
`

export const legacyWorkersEntryFile = () => `import { app } from './app'

export default app
`

export function handlersFile(snippets: EntryHandlerSnippet[]): string {
  const imports = [
    "import { app } from './app'",
    ...snippets.flatMap((snippet) => snippet.imports),
  ].sort((a, b) => {
    const [left, right] = [importPath(a), importPath(b)]
    return left < right ? -1 : left > right ? 1 : 0
  })
  const members = [
    '  fetch: app.fetch,',
    ...HANDLER_ORDER.flatMap((name) =>
      snippets
        .filter((snippet) => snippet.handler === name)
        .map((snippet) => `  ${name}: ${snippet.expression},`),
    ),
  ]
  return `${imports.join('\n')}

export const handlers = {
${members.join('\n')}
}
`
}

export const hasEntryHandlers = (manifest: Manifest) => manifest.runtime === 'cloudflare-workers'
