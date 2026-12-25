import { z } from 'zod'

export const moduleNamePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

const httpUrl = z.url().refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
}, 'must be http(s) without credentials')

const cliVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export const runtimes = z.enum(['cloudflare-workers', 'node'])

export const resourceAdapters = z.enum(['memory', 'db'])

// Strict: an older CLI must refuse a manifest with fields it does not know. Dropping them
// would erase what a newer CLI recorded on the next write.
export const manifestSchema = z.strictObject({
  version: z.literal(1),
  // The newest CLI that wrote to this project. Absent in projects from before it was recorded.
  kivo: z.string().regex(cliVersionPattern).optional(),
  runtime: runtimes,
  validation: z.enum(['zod', 'none']),
  modules: z.record(
    z.string(),
    z.strictObject({
      entity: z.string(),
      controllers: z.array(z.string()),
      useCases: z.array(z.object({ name: z.string(), uses: z.array(z.string()) })),
      ports: z.array(z.string()),
      adapters: z.array(z.object({ name: z.string(), port: z.string().nullable() })),
      resource: z
        .strictObject({
          entity: z.string(),
          validation: z.enum(['zod', 'none']),
          tests: z.boolean(),
          crud: z.boolean(),
          adapter: resourceAdapters.default('memory'),
          protected: z.boolean().default(false),
        })
        .optional(),
    }),
  ),
  capabilities: z
    .record(
      z.string(),
      z.object({ provider: z.string(), options: z.record(z.string(), z.unknown()).optional() }),
    )
    .default({}),
  files: z.record(z.string(), z.string()),
  // Hashes of the files `kivo create` writes once and leaves to the app. They are not in `files`,
  // so editing or deleting them never blocks a command. A path that is in both is managed.
  starter: z.record(z.string(), z.string()).optional(),
  jobs: z.array(z.object({ name: z.string() })).default([]),
  schedules: z.array(z.object({ name: z.string(), cron: z.string() })).default([]),
  listeners: z.array(z.object({ name: z.string(), event: z.string() })).default([]),
  httpClients: z
    .array(z.object({ name: z.string().regex(moduleNamePattern), baseUrl: httpUrl }))
    .default([]),
  websockets: z
    .array(
      z.object({ name: z.string().regex(moduleNamePattern), protected: z.boolean().optional() }),
    )
    .default([]),
  mcpTools: z.array(z.object({ name: z.string().regex(moduleNamePattern) })).default([]),
})

export type Manifest = z.infer<typeof manifestSchema>

export const MANIFEST_PATH = '.kivo/manifest.json'
