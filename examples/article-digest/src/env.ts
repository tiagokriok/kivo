import type { AuthUser } from './shared/auth/auth-user'

export type AppEnv = { Bindings: CloudflareBindings; Variables: { user: AuthUser | null } }
