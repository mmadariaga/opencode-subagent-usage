import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'subagent-usage',
  component: 'Pane',
  requestId: 'subagent-usage',
  props: {
    title: 'Usage',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const usage = {
  model: 'claude-test',
  input_tokens: 1_000,
  cache_read_input_tokens: 9_000,
  cache_creation_input_tokens: 400,
  output_tokens: 100,
}

const agent = (id: string, usd: number) => ({
  id,
  type: 'Explore',
  status: 'completed' as const,
  description: 'look',
  label: 'look',
  kind: 'local_agent' as const,
  taskStatus: 'completed' as const,
  startTime: 0,
  cwd: '/',
  tokenCount: 20_000,
  tokenSamples: [],
  hasRow: true,
  usage: [usage],
  cost: { usd },
  lastRequest: { at: 120_000, model: 'claude-haiku-5-5-20261001', effort: 'low' as const },
})

test('the pane averages the subagents of a type and totals the main agent', async ($, on) => {
  const clock = mock.clock(on)
  let listed = [agent('a1', 0.1), agent('a2', 0.3)]
  on('agent.list', () => ({ value: listed }))
  on('turn.complete', () => ({ text: '' }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { tokens: 50_000, window: 200_000 }, rateLimits: [], cost: { usd: 1 } },
  }))

  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '', usage } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /2 Explore - 2 min/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^  haiku-5\.5 low$/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /20k/ }))?.text).toBe('  20k ↓10k ↑500 - $0.20')
    expect(await ui.find({ type: 'Text', text: /^50k ↓10k ↑500 - \$0\.60$/ })).toBeDefined()
    await ui.unmount()
  }

  // Rows the engine drops stay counted.
  listed = []
  await clock.advance(1)
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: '', agentId: 'a1' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /2 Explore/ })).toBeDefined()
  await ui.unmount()
})

test('a session with no subagents shows only the main agent', async $ => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Main agent/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Subagents/ })).toBeUndefined()
  await ui.unmount()
})
