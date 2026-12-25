import { createLanguageModel } from '../adapters/workers-ai-language-model.adapter'
import type { LanguageModel } from '../ports/language-model.port'
import { withAiRetry } from './retry'

const models = new WeakMap<object, LanguageModel>()

export function getLanguageModel(env: object): LanguageModel {
  const cached = models.get(env)
  if (cached) return cached
  const model = withAiRetry(createLanguageModel(env))
  models.set(env, model)
  return model
}
