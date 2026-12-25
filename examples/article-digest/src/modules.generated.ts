import { OpenAPIHono } from '@hono/zod-openapi'
import type { AppEnv } from './env'
import { createArticlesModule } from './modules/articles/articles.module'
import { bearerScheme, docsHandler, openApiDocument } from './openapi.generated'

const app = new OpenAPIHono<AppEnv>()
app.openAPIRegistry.registerComponent('securitySchemes', 'bearer', bearerScheme)

export const modules = app
  .route('/articles', createArticlesModule())
  .doc('/openapi.json', openApiDocument)
  .get('/docs', docsHandler)
