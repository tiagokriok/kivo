import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: ['./src/modules/*/adapters/outbound/*.schema.ts', './src/shared/auth/auth.schema.ts'],
  out: './drizzle',
})
