import type { AgentInfo, TurnUsage } from 'claude-code'

import type { AgentRow } from '../types'

export type Group = {
  name: string
  sessions: number
  read: number
  write: number
  cost: number
  context: number | null
  minutes: number
}

export const readOf = (usage: TurnUsage) => usage.input_tokens + usage.cache_read_input_tokens

export const writeOf = (usage: TurnUsage) => usage.output_tokens + usage.cache_creation_input_tokens

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

// An agent that stopped keeps the end time it had; the engine holds no end time,
// so one first seen already stopped ends at its last request.
export function rowOf(agent: AgentInfo, previous: AgentRow | undefined, now: number): AgentRow {
  const isRunning = agent.status === 'running' || agent.status === 'pending'
  const usage = agent.usage ?? []

  return {
    type: agent.type,
    startTime: previous?.startTime ?? agent.startTime,
    endTime: isRunning ? now : (previous?.endTime ?? agent.lastRequest?.at ?? agent.startTime),
    read: usage.length ? sum(usage.map(readOf)) : (previous?.read ?? 0),
    write: usage.length ? sum(usage.map(writeOf)) : (previous?.write ?? 0),
    cost: agent.cost?.usd ?? previous?.cost ?? 0,
    context: agent.tokenCount || (previous?.context ?? null),
  }
}

// Every figure is the average per subagent of the group. Newest activity first.
export function groupsOf(rows: AgentRow[]): Group[] {
  const byType = new Map<string, AgentRow[]>()
  for (const row of rows) byType.set(row.type, [...(byType.get(row.type) ?? []), row])
  const lastOf = (list: AgentRow[]) => Math.max(...list.map(row => row.endTime))

  return [...byType]
    .sort(([a, x], [b, y]) => lastOf(y) - lastOf(x) || a.localeCompare(b))
    .map(([name, list]) => {
      const average = (values: number[]) => sum(values) / values.length
      const contexts = list.flatMap(row => (row.context === null ? [] : [row.context]))

      return {
        name,
        sessions: list.length,
        read: average(list.map(row => row.read)),
        write: average(list.map(row => row.write)),
        cost: average(list.map(row => row.cost)),
        context: contexts.length ? average(contexts) : null,
        minutes: average(list.map(row => Math.max(0, row.endTime - row.startTime))) / 60_000,
      }
    })
}

export function formatTokens(value: number): string {
  const trim = (figure: number) => String(Math.round(figure * 10) / 10)
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (value >= 1_000) return `${trim(value / 1_000)}k`

  return `${Math.round(value)}`
}

export const formatMinutes = (value: number) => (value < 1 ? '<1 min' : `${Math.round(value)} min`)
