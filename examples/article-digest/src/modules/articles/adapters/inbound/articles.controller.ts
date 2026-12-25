import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import type { AppEnv } from '../../../../env'
import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'
import type { GetArticle } from '../../application/use-cases/get-article.use-case'
import type { ListArticles } from '../../application/use-cases/list-articles.use-case'

const idParam = z.object({ id: z.string().min(1) })
const itemSchema = z.object({ id: z.string(), name: z.string() })
const notFoundSchema = z.object({ error: z.string() })
const invalidSchema = z.object({ success: z.literal(false), error: z.unknown() })
const unauthorizedSchema = z.object({ error: z.string() })
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })

const listRoute = createRoute({
  method: 'get',
  path: '/',
  security: [{ bearer: [] }],
  responses: {
    200: { description: 'List items', content: json(z.array(itemSchema)) },
    401: { description: 'Unauthorized', content: json(unauthorizedSchema) },
  },
})

const getRoute = createRoute({
  method: 'get',
  path: '/{id}',
  security: [{ bearer: [] }],
  request: { params: idParam },
  responses: {
    200: { description: 'Get an item', content: json(itemSchema) },
    400: { description: 'Invalid request', content: json(invalidSchema) },
    401: { description: 'Unauthorized', content: json(unauthorizedSchema) },
    404: { description: 'Not found', content: json(notFoundSchema) },
  },
})

export type ArticlesServices = {
  listArticles: ListArticles
  getArticle: GetArticle
}

export function createArticlesController(resolve: (env: AppEnv['Bindings']) => ArticlesServices) {
  const app = new OpenAPIHono<AppEnv>()
  app.use(requireAuth)
  return app
    .openapi(listRoute, async (c) => {
      const { listArticles } = resolve(c.env)
      return c.json(await listArticles.execute(), 200)
    })
    .openapi(getRoute, async (c) => {
      const { id } = c.req.valid('param')
      const { getArticle } = resolve(c.env)
      const item = await getArticle.execute(id)
      return item ? c.json(item, 200) : c.json({ error: 'Not found' }, 404)
    })
}
