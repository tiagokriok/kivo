import { swaggerUI } from '@hono/swagger-ui'
import pkg from '../package.json'

export const openApiDocument = {
  openapi: '3.0.0',
  info: { title: pkg.name, version: pkg.version },
}

export const bearerScheme = { type: 'http', scheme: 'bearer' } as const

export const docsHandler = swaggerUI({ url: '/openapi.json' })
