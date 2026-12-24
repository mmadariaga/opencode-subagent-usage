export type AgentRow = {
  type: string
  model: string
  effort: string
  startTime: number
  endTime: number
  read: number
  write: number
  cost: number
  context: number | null
}

export type MainRow = {
  command: string
  model: string
  effort: string
  read: number
  write: number
  cost: number
  context: number | null
  firstAt: number | null
  lastAt: number | null
  isBusy: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'subagent-usage': {
      agents: Shaped<Record<string, AgentRow>>
      main: Shaped<MainRow>
    }
  }
}
