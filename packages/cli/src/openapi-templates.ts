import type { Manifest } from './manifest.js'

export const OPENAPI_PATH = 'src/openapi.generated.ts'

export const hasProtectedResource = (manifest: Manifest) =>
  Object.values(manifest.modules).some((entry) => entry.resource?.protected)

export const openApiFile = ({
  guarded = false,
}: {
  guarded?: boolean
} = {}) => `import { swaggerUI } from '@hono/swagger-ui'
import pkg from '../package.json'

export const openApiDocument = {
  openapi: '3.0.0',
  info: { title: pkg.name, version: pkg.version },
}
${
  guarded
    ? `
export const bearerScheme = { type: 'http', scheme: 'bearer' } as const
`
    : ''
}
export const docsHandler = swaggerUI({ url: '/openapi.json' })
`
