export type ArticlePage = { title: string; text: string }

export type ArticleFetcher = {
  // Rejects with an ArticleFailure.
  fetch(url: string): Promise<ArticlePage>
}
