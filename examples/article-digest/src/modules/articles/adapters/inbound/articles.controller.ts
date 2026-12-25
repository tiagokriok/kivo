import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import type { AppEnv } from '../../../../env'
import { clientNetwork } from '../../../../shared/client-ip'
import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'
import type { DeleteArticle } from '../../application/use-cases/delete-article.use-case'
import type { GetArticle } from '../../application/use-cases/get-article.use-case'
import type { ListArticles } from '../../application/use-cases/list-articles.use-case'
import type { SubmitArticle } from '../../application/use-cases/submit-article.use-case'

const idParam = z.object({ id: z.string().min(1) })
const submitBody = z.object({
  url: z.string().min(1).openapi({ example: 'https://blog.cloudflare.com/workers-ai/' }),
})
const articleSchema = z.object({
  id: z.string(),
  url: z.string(),
  status: z.enum(['queued', 'processing', 'done', 'failed']),
  digest: z
    .object({ title: z.string(), summary: z.string(), keyPoints: z.array(z.string()) })
    .nullable(),
  failure: z
    .enum(['fetch_failed', 'unsupported_page', 'not_enough_text', 'daily_limit', 'summary_failed'])
    .nullable(),
  createdAt: z.string(),
})
const errorSchema = z.object({ error: z.string() })
const invalidSchema = z.object({ success: z.literal(false), error: z.unknown() })
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })
const unauthorized = { description: 'Unauthorized', content: json(errorSchema) }
const notFound = { description: 'Not found', content: json(errorSchema) }

const listRoute = createRoute({
  method: 'get',
  path: '/',
  summary: 'List your latest articles',
  security: [{ bearer: [] }],
  responses: {
    200: { description: 'Your articles, newest first', content: json(z.array(articleSchema)) },
    401: unauthorized,
  },
})

const getRoute = createRoute({
  method: 'get',
  path: '/{id}',
  summary: 'Get one of your articles',
  security: [{ bearer: [] }],
  request: { params: idParam },
  responses: {
    200: { description: 'The article, with its digest once done', content: json(articleSchema) },
    401: unauthorized,
    404: notFound,
  },
})

const submitRoute = createRoute({
  method: 'post',
  path: '/',
  summary: 'Submit a link to summarize',
  security: [{ bearer: [] }],
  request: { body: { content: json(submitBody), required: true } },
  responses: {
    202: { description: 'Queued, poll the article for its digest', content: json(articleSchema) },
    400: {
      description: 'Invalid body, or not a public https link',
      content: json(z.union([errorSchema, invalidSchema])),
    },
    401: unauthorized,
    429: { description: 'A daily limit was reached', content: json(errorSchema) },
  },
})

const deleteRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  summary: 'Delete one of your articles',
  security: [{ bearer: [] }],
  request: { params: idParam },
  responses: { 204: { description: 'Deleted' }, 401: unauthorized, 404: notFound },
})

export type ArticlesServices = {
  listArticles: ListArticles
  getArticle: GetArticle
  submitArticle: SubmitArticle
  deleteArticle: DeleteArticle
}

const ownerId = (c: Context<AppEnv>) => {
  const user = c.get('user')
  if (!user) throw new Error('requireAuth must run first')
  return user.id
}

export function createArticlesController(resolve: (env: AppEnv['Bindings']) => ArticlesServices) {
  const app = new OpenAPIHono<AppEnv>()
  app.use(requireAuth)
  return app
    .openapi(listRoute, async (c) => {
      const { listArticles } = resolve(c.env)
      return c.json(await listArticles.execute(ownerId(c)), 200)
    })
    .openapi(getRoute, async (c) => {
      const { id } = c.req.valid('param')
      const { getArticle } = resolve(c.env)
      const article = await getArticle.execute(ownerId(c), id)
      return article ? c.json(article, 200) : c.json({ error: 'Not found' }, 404)
    })
    .openapi(submitRoute, async (c) => {
      const { url } = c.req.valid('json')
      const { submitArticle } = resolve(c.env)
      const visitor = clientNetwork(c.req.raw.headers)
      const result = await submitArticle.execute({ ownerId: ownerId(c), visitor, url })
      if (result.ok) return c.json(result.article, 202)
      return c.json({ error: result.error }, result.error === 'invalid_url' ? 400 : 429)
    })
    .openapi(deleteRoute, async (c) => {
      const { id } = c.req.valid('param')
      const { deleteArticle } = resolve(c.env)
      const removed = await deleteArticle.execute(ownerId(c), id)
      return removed ? c.body(null, 204) : c.json({ error: 'Not found' }, 404)
    })
}
