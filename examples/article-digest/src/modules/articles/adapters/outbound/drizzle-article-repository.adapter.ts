import { eq } from 'drizzle-orm'
import type { Db } from '../../../../shared/db/client'
import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import { articlesTable as table } from './article.schema'

export function createDrizzleArticleRepository(db: Db): ArticleRepository {
  const find = (id: string) => db.select().from(table).where(eq(table.id, id)).get()
  return {
    list: async () => db.select().from(table).all(),
    getById: async (id) => find(id),
  }
}
