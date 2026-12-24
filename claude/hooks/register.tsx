import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRow, MainRow } from '../types'
import { engineOf, formatMinutes, formatTokens, groupsOf, readOf, rowOf, writeOf } from './usage'

const PANE = 'subagent-usage'
const POLL_MS = 2000
// Wide enough for a group line; a width the person dragged the dock to still wins.
const COLUMNS = 40

const NO_AGENTS: Record<string, AgentRow> = {}
const NO_MAIN: MainRow = { command: '', model: '', effort: '', read: 0, write: 0, cost: 0, context: null, firstAt: null, lastAt: null, isBusy: false }

const agents = atom({ plugin: 'subagent-usage', key: 'agents' } as const, NO_AGENTS, {
  shape: 'agents-1',
})
const main = atom({ plugin: 'subagent-usage', key: 'main' } as const, NO_MAIN, { shape: 'main-1' })

// `lasts: 'transcript'` brings both values back on a resume, which the engine's
// own agent list does not survive.
async function refresh($: EngineInterface) {
  const now = await $.clock.now()
  const live = await $.agent.list()
  const stored = await read($, agents)
  const changed = live
    .map(agent => [agent.id, rowOf(agent, stored[agent.id], now)] as const)
    .filter(([id, row]) => JSON.stringify(row) !== JSON.stringify(stored[id]))
  if (changed.length > 0) {
    await update($, agents, rows => ({ ...rows, ...Object.fromEntries(changed) }), { lasts: 'transcript' })
  }
  // The engine totals the cost of the whole session only, so the main agent's is
  // what the subagents did not spend.
  const session = await $.session.usage()
  const spent = Object.values(await read($, agents)).reduce((total, row) => total + row.cost, 0)
  const cost = Math.max(0, (session.cost?.usd ?? 0) - spent)
  const context = session.context.tokens ?? null
  const self = await read($, main)
  if (self.isBusy || self.cost !== cost || self.context !== context) {
    await update($, main, row => ({ ...row, cost, context, lastAt: row.isBusy ? now : row.lastAt }), {
      lasts: 'transcript',
    })
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'subagent-usage',
      description: 'Show tokens, cost and time of the subagents in a pane',
    })
    $.clock.every(POLL_MS, () => void refresh($))
    void $.ui.open({ id: PANE, title: 'Usage', columns: COLUMNS })

    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (e.command === 'subagent-usage') {
      await refresh($)
      await $.ui.open({ id: PANE, title: 'Usage', columns: COLUMNS })

      return { text: 'Usage pane opened.' }
    }
    // Built-ins such as /model say nothing about what the main agent is doing.
    const known = (await $.command.list()).find(command => command.name === e.command)
    if (known && known.source !== 'builtin') {
      await update($, main, row => ({ ...row, command: e.command }), { lasts: 'transcript' })
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const now = await $.clock.now()
      await update($, main, row => ({ ...row, firstAt: row.firstAt ?? now, lastAt: now, isBusy: true }), {
        lasts: 'transcript',
      })
    }

    return next(e)
  })

  // The main loop's model and effort are only told by its requests.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      const effort = String(e.effort ?? '')
      const self = await read($, main)
      if (self.model !== e.model || self.effort !== effort) {
        await update($, main, row => ({ ...row, model: e.model, effort }), { lasts: 'transcript' })
      }
    }

    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const { usage } = e
    if (e.agentId === undefined) {
      const now = await $.clock.now()
      await update(
        $,
        main,
        row => ({
          ...row,
          read: row.read + (usage ? readOf(usage) : 0),
          write: row.write + (usage ? writeOf(usage) : 0),
          lastAt: now,
          isBusy: false,
        }),
        { lasts: 'transcript' },
      )
    }
    // Read the agent now, before the engine drops the row of a finished one.
    await refresh($)

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const self = await read($, main)
    const groups = groupsOf(Object.values(await read($, agents)))
    const facts = [
      self.command,
      self.firstAt !== null && self.lastAt !== null ? formatMinutes((self.lastAt - self.firstAt) / 60_000) : '',
    ].filter(Boolean)
    const engine = engineOf(self.model, self.effort)

    const mainSize = self.context ? `${formatTokens(self.context)} ` : ''
    const mainCost = self.cost > 0 ? ` - $${self.cost.toFixed(2)}` : ''

    return (
      <Box flexDirection="column" paddingLeft={2}>
        <Text bold>Main agent</Text>
        {facts.length > 0 && <Text dimColor>{facts.join(' - ')}</Text>}
        {engine !== '' && <Text dimColor>{engine}</Text>}
        <Text dimColor>{`${mainSize}↓${formatTokens(self.read)} ↑${formatTokens(self.write)}${mainCost}`}</Text>
        {groups.length > 0 && <Text> </Text>}
        {groups.length > 0 && <Text bold>Subagents</Text>}
        {groups.map(group => {
          const size = group.context === null ? '' : `${formatTokens(group.context)} `
          const cost = group.cost > 0 ? ` - $${group.cost.toFixed(2)}` : ''

          return (
            <Box flexDirection="column">
              <Text dimColor>{`${group.sessions} ${group.name} - ${formatMinutes(group.minutes)}`}</Text>
              {group.engines !== '' && <Text dimColor>{`  ${group.engines}`}</Text>}
              <Text dimColor>{`  ${size}↓${formatTokens(group.read)} ↑${formatTokens(group.write)}${cost}`}</Text>
            </Box>
          )
        })}
      </Box>
    )
  })
}
