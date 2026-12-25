export type ScheduledTask = {
  name: string
  cron: string
  run: (env: object) => void | Promise<void>
}

export type Scheduler = {
  dispatch(cron: string, env: object): Promise<void>
}
