import type { Manifest } from './manifest.js'

export const HANDLERS_PATH = 'src/handlers.generated.ts'
export const WORKERS_ENTRY_PATH = 'src/index.ts'

export type EntryHandlerName = 'queue' | 'scheduled'

export type EntryHandlerSnippet = {
  handler: EntryHandlerName
  imports: string[]
  expression: string
}

export type EntryWrapperSnippet = {
  imports: string[]
  wrapper: string
}

const HANDLER_ORDER: EntryHandlerName[] = ['queue', 'scheduled']

const importPath = (line: string) => /from '([^']+)'/.exec(line)?.[1] ?? line

export const workersEntryFile = () => `import { handlers } from './handlers.generated'

export default handlers
`

export const legacyWorkersEntryFile = () => `import { app } from './app'

export default app
`

export function handlersFile(
  snippets: EntryHandlerSnippet[],
  wrappers: EntryWrapperSnippet[] = [],
): string {
  const imports = [
    "import { app } from './app'",
    ...snippets.flatMap((snippet) => snippet.imports),
    ...wrappers.flatMap((wrapper) => wrapper.imports),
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
  const object = `{
${members.join('\n')}
}`
  const wrapped = wrappers.reduce((inner, { wrapper }) => `${wrapper}(${inner})`, object)
  return `${imports.join('\n')}

export const handlers = ${wrapped}
`
}

export const hasEntryHandlers = (manifest: Manifest) => manifest.runtime === 'cloudflare-workers'
