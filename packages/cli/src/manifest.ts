import { z } from 'zod'

export const manifestSchema = z.object({
  version: z.literal(1),
  runtime: z.literal('cloudflare-workers'),
  validation: z.enum(['zod', 'none']),
  modules: z.record(
    z.string(),
    z.object({
      entity: z.string(),
      controllers: z.array(z.string()),
      useCases: z.array(z.object({ name: z.string(), uses: z.array(z.string()) })),
      ports: z.array(z.string()),
      adapters: z.array(z.object({ name: z.string(), port: z.string().nullable() })),
      resource: z
        .object({
          entity: z.string(),
          validation: z.enum(['zod', 'none']),
          tests: z.boolean(),
          crud: z.literal(false),
        })
        .optional(),
    }),
  ),
  files: z.record(z.string(), z.string()),
})

export type Manifest = z.infer<typeof manifestSchema>

export const MANIFEST_PATH = '.kivo/manifest.json'
