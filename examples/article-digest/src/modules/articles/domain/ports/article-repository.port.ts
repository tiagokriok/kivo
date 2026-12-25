import type { Article } from '../entities/article.entity'

export type ArticleRepository = {
  list(): Promise<Article[]>
  getById(id: string): Promise<Article | undefined>
}
