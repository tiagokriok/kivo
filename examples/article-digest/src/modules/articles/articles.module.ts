import { OpenAPIHono } from '@hono/zod-openapi'
import type { AppEnv } from '../../env'
import { getQueue } from '../../shared/queue/client'
import { createArticlesController } from './adapters/inbound/articles.controller'
import { createDeleteArticle } from './application/use-cases/delete-article.use-case'
import { createGetArticle } from './application/use-cases/get-article.use-case'
import { createListArticles } from './application/use-cases/list-articles.use-case'
import { createSubmitArticle } from './application/use-cases/submit-article.use-case'
import { createArticlesAdapters } from './articles.adapters'

export function createArticlesModule() {
  const servicesFor = (env: AppEnv['Bindings']) => {
    const { articleRepository, summaryQuota } = createArticlesAdapters(env)
    const enqueueSummary = (id: string) => getQueue(env).enqueue('summarize-article', { id })
    return {
      listArticles: createListArticles({ articleRepository }),
      getArticle: createGetArticle({ articleRepository }),
      submitArticle: createSubmitArticle({ articleRepository, summaryQuota, enqueueSummary }),
      deleteArticle: createDeleteArticle({ articleRepository }),
    }
  }
  return new OpenAPIHono<AppEnv>().route('/', createArticlesController(servicesFor))
}
