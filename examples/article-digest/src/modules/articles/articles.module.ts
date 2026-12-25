import { OpenAPIHono } from '@hono/zod-openapi'
import type { AppEnv } from '../../env'
import { createDb } from '../../shared/db/client'
import { createArticlesController } from './adapters/inbound/articles.controller'
import { createDrizzleArticleRepository } from './adapters/outbound/drizzle-article-repository.adapter'
import { createGetArticle } from './application/use-cases/get-article.use-case'
import { createListArticles } from './application/use-cases/list-articles.use-case'

export function createArticlesModule() {
  const servicesFor = (env: AppEnv['Bindings']) => {
    const articleRepository = createDrizzleArticleRepository(createDb(env))
    return {
      listArticles: createListArticles({ articleRepository }),
      getArticle: createGetArticle({ articleRepository }),
    }
  }
  return new OpenAPIHono<AppEnv>().route('/', createArticlesController(servicesFor))
}
