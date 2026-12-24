import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifierFor,
  commandWindowsFromMessages,
  describeSession,
  empty,
  formatMinutes,
  formatTokens,
  perSession,
  POLL_MS,
  resolveCommandName,
  trackUsage,
  walk,
} from "../src/usage.js"

const page = (data = [], next = null) => ({ data, cursor: { next } })
const flush = () => new Promise((resolve) => setImmediate(resolve))
const child = (id, cost = 1, extra = {}) => ({
  id,
  cost,
  tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
  ...extra,
})
// Nothing is known about a subagent's messages unless a test provides them.
const unknown = { context: 0, contextSessions: 0, elapsed: 0, elapsedSessions: 0, lastMessageAt: null }

test("walk includes every page and descendant, excluding the parent, grouped by agent", async () => {
  const calls = []
  const signal = new AbortController().signal
  const client = { session: { async list(input, options) {
    assert.equal(options.signal, signal)
    calls.push(input)
    if (input.parentID === "root") {
      return input.cursor
        ? page([child("b", 2, { agent: "explore" })])
        : page([child("a", 1, { agent: "explore" })], "next")
    }
    if (input.parentID === "a") return page([child("grandchild", 3, { agent: "budget-explorer" })])
    return page()
  } } }
  assert.deepEqual(await walk(client, (id) => id === "grandchild" ? "running" : "idle", "root", signal), {
    cost: 6,
    tokens: 45,
    sessions: 3,
    active: 1,
    groups: [
      { name: "explore", cost: 3, tokens: 30, sessions: 2, active: 0, read: 10, write: 20, ...unknown },
      { name: "budget-explorer", cost: 3, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
    ],
  })
  assert.ok(calls.some((input) => input.parentID === "root" && input.cursor === "next"))
})

test("walk sums context and running time per group and shares every figure per subagent", async () => {
  const client = { session: { async list({ parentID }) {
    return parentID === "root" ? page([
      child("a", 1, { agent: "explore" }),
      child("b", 2, { agent: "explore" }),
      child("c", 3, { agent: "worker" }),
    ]) : page()
  } } }
  const details = {
    a: { context: 74_550, elapsed: 13 * 60_000 },
    b: { context: 95_450, elapsed: 7 * 60_000 },
    c: null,
  }
  const asked = []
  const { groups } = await walk(client, () => "idle", "root", undefined, new Set(), undefined, async (session) => {
    asked.push(session.id)
    return details[session.id]
  })
  assert.deepEqual(asked, ["a", "b", "c"])
  assert.deepEqual(groups, [
    {
      name: "explore", cost: 3, tokens: 30, sessions: 2, active: 0, read: 10, write: 20,
      context: 170_000, contextSessions: 2, elapsed: 20 * 60_000, elapsedSessions: 2, lastMessageAt: null,
    },
    { name: "worker", cost: 3, tokens: 15, sessions: 1, active: 0, read: 5, write: 10, ...unknown },
  ])
  assert.deepEqual(perSession(groups[0]), { cost: 1.5, read: 5, write: 10, context: 85_000, minutes: 10 })
  // The context size is written like every other token figure of the block.
  assert.equal(formatTokens(perSession(groups[0]).context), "85k")
  assert.equal(formatTokens(perSession(groups[0]).read), "5")
  // A subagent that reported nothing is not counted against the others.
  assert.deepEqual(perSession(groups[1]), { cost: 3, read: 5, write: 10, context: null, minutes: null })
})

test("walk orders groups by the newest last-message timestamp, most recent first", async () => {
  const client = { session: { async list({ parentID }) {
    return parentID === "root" ? page([
      child("a", 1, { agent: "explore" }),
      child("b", 1, { agent: "explore" }),
      child("c", 5, { agent: "worker" }),
      child("d", 9, { agent: "silent" }),
      child("e", 2, { agent: "older" }),
    ]) : page()
  } } }
  const times = { a: 100, b: 400, c: 300, e: 200 }
  const { groups } = await walk(client, () => "idle", "root", undefined, new Set(), undefined, async (session) => ({
    context: null,
    elapsed: null,
    lastMessageAt: times[session.id] ?? null,
  }))
  assert.deepEqual(groups.map((group) => [group.name, group.lastMessageAt]), [
    ["explore", 400],
    ["worker", 300],
    ["older", 200],
    ["silent", null],
  ])
})

test("walk guards cycles and duplicate accounting", async () => {
  const client = { session: { async list({ parentID }) {
    return parentID === "root" ? page([child("a"), child("a"), child("root")]) : page([child("root")])
  } } }
  assert.deepEqual(await walk(client, () => "idle", "root"), {
    cost: 1,
    tokens: 15,
    sessions: 1,
    active: 0,
    groups: [{ name: "otros", cost: 1, tokens: 15, sessions: 1, active: 0, read: 5, write: 10, ...unknown }],
  })
})

test("walk handles empty usage and rejects failed requests", async () => {
  const client = { session: { list: async () => page() } }
  assert.deepEqual(await walk(client, () => "idle", "root"), empty())
  client.session.list = async ({ parentID }) => parentID === "root" ? page([{ id: "a" }]) : page()
  assert.deepEqual(await walk(client, () => "idle", "root"), {
    ...empty(),
    sessions: 1,
    groups: [{ name: "otros", cost: 0, tokens: 0, sessions: 1, active: 0, read: 0, write: 0, ...unknown }],
  })
  client.session.list = async () => { throw new Error("offline") }
  await assert.rejects(walk(client, () => "idle", "root"), /offline/)
})

test("describeSession reads the first, last, and last assistant message of a session", async () => {
  const signal = new AbortController().signal
  const queries = []
  const message = (extra) => page([{ id: "m", ...extra }])
  const client = { message: { async list(input, options) {
    assert.equal(options.signal, signal)
    queries.push(input)
    if (input.type === "assistant") {
      return message({ type: "assistant", tokens: { input: 1000, output: 50, reasoning: 10, cache: { read: 5000, write: 200 } } })
    }
    return message({ type: input.order === "asc" ? "user" : "idle", time: { created: input.order === "asc" ? 60_000 : 240_999 } })
  } } }
  assert.deepEqual(await describeSession(client, "a", signal), { context: 6260, elapsed: 180_999, lastMessageAt: 240_999 })
  assert.deepEqual(queries, [
    { sessionID: "a", limit: 1, order: "asc" },
    { sessionID: "a", limit: 1, order: "desc" },
    { sessionID: "a", limit: 1, order: "desc", type: "assistant" },
  ])
  // A session without a completed step has no context size.
  const silent = { message: { list: async ({ type }) => message({ type: type ?? "user", time: { created: 5 } }) } }
  assert.deepEqual(await describeSession(silent, "a"), { context: null, elapsed: 0, lastMessageAt: 5 })
  // A session that never got a message, or a client without the endpoint, knows nothing.
  const quiet = { message: { list: async () => page() } }
  assert.deepEqual(await describeSession(quiet, "a"), { context: null, elapsed: null, lastMessageAt: null })
  assert.equal(await describeSession({}, "a"), null)
})

test("formatTokens uses compact thousand and million units attached to the figure", () => {
  assert.equal(formatTokens(10_000_000), "10M")
  assert.equal(formatTokens(14_779_007), "14.8M")
  assert.equal(formatTokens(8_501_000), "8.5M")
  assert.equal(formatTokens(1_500_000), "1.5M")
  assert.equal(formatTokens(3_426_900), "3.4M")
  assert.equal(formatTokens(306_206), "306.2k")
  assert.equal(formatTokens(1500), "1.5k")
  assert.equal(formatTokens(14_779), "14.8k")
  assert.equal(formatTokens(15), "15")
})

test("running time is written in whole minutes", () => {
  assert.equal(formatMinutes(null), "")
  assert.equal(formatMinutes(0), "<1 min")
  assert.equal(formatMinutes(0.82), "<1 min")
  assert.equal(formatMinutes(12.4), "12 min")
})

test("commands come from envelopes, metadata, and slash commands", () => {
  assert.deepEqual(commandWindowsFromMessages([
    { type: "user", time: { created: 1000 }, text: "hello" },
    {
      type: "user",
      time: { created: 2000 },
      text: "Fetch instructions.\n\nInvocationEnvelope:\n  command_name: explore\n  arguments_value: x",
    },
    { type: "assistant", time: { created: 2500 }, text: "command_name: ignored" },
    { type: "user", time: { created: 3000 }, metadata: { command: "sai-build" }, text: "build it" },
    { type: "user", time: { created: 4000 }, metadata: { displayText: "/sai-merge change" }, text: "merge it" },
  ]), [
    { name: "explore", time: 2000 },
    { name: "sai-build", time: 3000 },
    { name: "sai-merge", time: 4000 },
  ])
})

test("classifier labels agent, command, and other sessions, agent first", () => {
  assert.equal(resolveCommandName("explore", ["sai-plan", "sai-explore"]), "sai-explore")
  const classify = classifierFor([{ name: "explore", time: 100 }], (name) => resolveCommandName(name, ["sai-explore", "sai-build"]))
  // An agent keeps its own group, whatever command was running when it started.
  assert.equal(classify({ time: { created: 150 }, agent: "executor" }), "executor")
  assert.equal(classify({ time: { created: 50 }, agent: "executor" }), "executor")
  assert.equal(classify({ time: { created: 50 }, agent: "explore" }), "explore")
  assert.equal(classify({ agent: "explore", metadata: { command: "build" } }), "explore")
  assert.equal(classify({ title: "Review by @reviewer subagent", time: { created: 150 } }), "reviewer")
  // Without an agent, the command the session names or was started in applies.
  assert.equal(classify({ metadata: { command: "build" } }), "sai-build")
  assert.equal(classify({ time: { created: 150 } }), "sai-explore")
  assert.equal(classify({ time: { created: 50 } }), "otros")
})

function harness(t, list, options = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const listeners = new Map()
  const updates = []
  let resets = 0
  const context = {
    client: {
      ...options.client,
      session: { list, ...(options.client?.session ?? {}) },
    },
    data: {
      session: {
        status: options.status ?? (() => "running"),
        ...(options.sessionGet ? { get: options.sessionGet } : {}),
      },
      ...(options.dataLocation ? { location: { command: { list: () => options.dataLocation } } } : {}),
      on(type, callback) {
        listeners.set(type, callback)
        return () => listeners.delete(type)
      },
    },
    ...(options.location ? { location: options.location } : {}),
  }
  const tracker = trackUsage(context, (value) => updates.push(value), () => resets++)
  t.after(() => tracker.dispose())
  return { tracker, listeners, updates, resets: () => resets }
}

test("tracker polls, refreshes on V2 events, and keeps last good totals on failure", async (t) => {
  let cost = 1
  let failed = false
  const h = harness(t, async ({ parentID }) => {
    if (failed) throw new Error("offline")
    return parentID === "root" ? page([child("a", cost)]) : page()
  })
  h.tracker.select("root")
  await flush()
  assert.equal(h.updates.at(-1).cost, 1)
  cost = 2
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(h.updates.at(-1).cost, 2)
  cost = 3
  h.listeners.get("session.usage.updated")()
  await flush()
  assert.equal(h.updates.at(-1).cost, 3)
  failed = true
  h.listeners.get("session.status.updated")()
  await flush()
  assert.equal(h.updates.length, 3)
})

test("tracker keeps one group per agent and names the main agent's command", async (t) => {
  const calls = []
  const envelope = {
    type: "user",
    time: { created: 1000 },
    text: "InvocationEnvelope:\n  command_name: explore\n  arguments_value: ",
  }
  const messageList = async (input, options) => {
    calls.push(input)
    assert.equal(options.signal.aborted, false)
    // Behave like the server: the cursor carries the order and is rejected
    // next to it; a forward anchor comes back even after the last page.
    if (input.cursor !== undefined && input.order !== undefined) throw new Error("Cursor cannot be combined with order")
    if (input.cursor !== undefined) return { data: [], cursor: {} }
    return { data: [envelope], cursor: { next: "anchor" } }
  }
  const h = harness(t, async ({ parentID }) => {
    if (parentID === "root") {
      return page([
        child("a", 1, { agent: "explore", time: { created: 2000 } }),
        child("b", 2, { agent: "executor", time: { created: 3000 } }),
      ])
    }
    return page()
  }, {
    client: {
      session: { get: async () => ({ id: "root", cost: 3, tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 5, write: 0 } } }) },
      message: { list: messageList },
    },
    dataLocation: [{ name: "sai-explore" }, { name: "sai-plan" }],
  })
  h.tracker.select("root")
  await flush()
  const last = h.updates.at(-1)
  // The message source also answers the root's first and last message, which
  // are the same message: the main agent ran for no time between them, and
  // carries the command its user message invoked.
  assert.deepEqual(last.main, { cost: 3, read: 15, write: 20, context: null, minutes: 0, command: "sai-explore" })
  // With no assistant step among them, a subagent reports a running time but no context.
  // The root's command does not absorb the subagents: each agent keeps a group.
  assert.deepEqual(last.groups, [
    {
      name: "executor",
      cost: 2,
      tokens: 15,
      sessions: 1,
      active: 1,
      read: 5,
      write: 10,
      context: 0,
      contextSessions: 0,
      elapsed: 0,
      elapsedSessions: 1,
      lastMessageAt: 1000,
    },
    {
      name: "explore",
      cost: 1,
      tokens: 15,
      sessions: 1,
      active: 1,
      read: 5,
      write: 10,
      context: 0,
      contextSessions: 0,
      elapsed: 0,
      elapsedSessions: 1,
      lastMessageAt: 1000,
    },
  ])
  // The first page is asked for by order, the empty page after the anchor by
  // cursor alone, and neither again on later polls. The main agent's own
  // single-message reads (limit: 1) are not part of that lookup.
  const lookup = (input) => input.sessionID === "root" && input.limit === undefined
  const rootCalls = () => calls.filter(lookup)
  assert.deepEqual(rootCalls(), [
    { sessionID: "root", type: "user", order: "asc" },
    { sessionID: "root", type: "user", cursor: "anchor" },
  ])
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(rootCalls().length, 2)
})

test("tracker keeps agent groups as subagents appear, whatever command runs", async (t) => {
  let includeSecond = false
  const h = harness(t, async ({ parentID }) => {
    if (parentID === "root") {
      return page([
        child("a", 1, { agent: "explore", time: { created: 1000 } }),
        ...(includeSecond ? [child("b", 2, { agent: "executor", time: { created: 3000 } })] : []),
      ])
    }
    if (parentID === "a") return page([child("nested", 1, { agent: "budget-explorer", time: { created: 1100 } })])
    return page()
  })
  h.tracker.select("root")
  await flush()
  assert.deepEqual(h.updates.at(-1).groups, [
    { name: "budget-explorer", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
    { name: "explore", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
  ])
  includeSecond = true
  h.listeners.get("command.executed")({
    created: 2000,
    data: { name: "sai-explore", sessionID: "root" },
  })
  await flush()
  // The command that just ran names neither subagent: their agents do.
  assert.deepEqual(h.updates.at(-1).groups, [
    { name: "executor", cost: 2, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
    { name: "budget-explorer", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
    { name: "explore", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
  ])
})

test("tracker shows the most recently active agent group first", async (t) => {
  const lastTimes = { a: 2 * 60_000, b: 9 * 60_000 }
  const h = harness(t, async ({ parentID }) => parentID === "root"
    ? page([child("a", 5, { agent: "explore" }), child("b", 1, { agent: "executor" })])
    : page(), {
    client: { message: { async list(input) {
      if (input.sessionID === "root") return page()
      if (input.type === "assistant") return page()
      return page([{ type: "user", time: { created: input.order === "asc" ? 0 : lastTimes[input.sessionID] } }])
    } } },
  })
  h.tracker.select("root")
  await flush()
  assert.deepEqual(h.updates.at(-1).groups.map((group) => group.name), ["executor", "explore"])
})

test("tracker describes subagents from their messages and re-reads only what changes", async (t) => {
  const asks = []
  const running = new Set(["a"])
  let cost = 1
  const h = harness(t, async ({ parentID }) => parentID === "root" ? page([child("a", cost), child("b", 2)]) : page(), {
    status: (id) => running.has(id) ? "running" : "idle",
    client: { message: { async list(input) {
      asks.push(input)
      if (input.type === "assistant") return page([{ type: "assistant", tokens: { input: 1000, output: 50, cache: { read: 5000, write: 200 } } }])
      return page([{ type: "user", time: { created: input.order === "asc" ? 0 : 25 * 60_000 } }])
    } } },
  })
  // The same source serves the root's command lookup; count the subagents only.
  const reads = () => asks.filter((input) => input.sessionID !== "root").length
  h.tracker.select("root")
  await flush()
  assert.deepEqual(h.updates.at(-1).groups, [{
    name: "otros",
    cost: 3,
    tokens: 30,
    sessions: 2,
    active: 1,
    read: 10,
    write: 20,
    context: 12_500,
    contextSessions: 2,
    elapsed: 50 * 60_000,
    elapsedSessions: 2,
    lastMessageAt: 25 * 60_000,
  }])
  assert.deepEqual(perSession(h.updates.at(-1).groups[0]), { cost: 1.5, read: 5, write: 10, context: 6250, minutes: 25 })
  // Three single-message reads per subagent on the first pass.
  assert.equal(reads(), 6)
  // Every poll re-reads a running subagent and leaves an idle one alone.
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(reads(), 9)
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(reads(), 12)
  // A subagent that stopped running, here with its final usage recorded, is
  // read once more; after that an unchanged record is never read again.
  running.delete("a")
  cost = 4
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(reads(), 15)
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(reads(), 15)
})

test("tracker reports the viewed session itself as the main agent", async (t) => {
  let fail = false
  const record = { id: "root", cost: 2, tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 5, write: 0 } } }
  const h = harness(t, async ({ parentID }) => parentID === "root" ? page([child("a")]) : page(), {
    client: {
      session: { async get() {
        if (fail) throw new Error("gone")
        return record
      } },
      message: { async list(input) {
        if (input.type === "assistant") return page([{ type: "assistant", tokens: { input: 1000, cache: { read: 0 } } }])
        return page([{ type: "user", time: { created: input.order === "asc" ? 0 : 25 * 60_000 } }])
      } },
    },
    dataLocation: [{ name: "sai-explore" }, { name: "sai-plan" }],
  })
  h.tracker.select("root")
  await flush()
  const main = { cost: 2, read: 15, write: 20, context: 1000, minutes: 25, command: "" }
  assert.deepEqual(h.updates.at(-1).main, main)
  // The command of the main agent is the one invoked most recently, resolved
  // against the available commands like a subagent group's name.
  h.listeners.get("command.executed")({ created: 1000, data: { name: "plan", sessionID: "root" } })
  await flush()
  assert.equal(h.updates.at(-1).main.command, "sai-plan")
  h.listeners.get("command.executed")({ created: 2000, data: { name: "explore", sessionID: "root" } })
  await flush()
  assert.deepEqual(h.updates.at(-1).main, { ...main, command: "sai-explore" })
  // A session that cannot be read leaves the block out; its subagents stay.
  fail = true
  h.listeners.get("session.usage.updated")()
  await flush()
  assert.equal(h.updates.at(-1).main, null)
  assert.equal(h.updates.at(-1).sessions, 1)
})

test("tracker reads the main agent from the sidebar's own copy when the client cannot", async (t) => {
  const record = { id: "root", cost: 2, tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 5, write: 0 } } }
  const h = harness(t, async ({ parentID }) => parentID === "root" ? page([child("a")]) : page(), {
    client: { message: { async list(input) {
      if (input.type === "assistant") return page([{ type: "assistant", tokens: { input: 1000, cache: { read: 0 } } }])
      return page([{ type: "user", time: { created: input.order === "asc" ? 0 : 25 * 60_000 } }])
    } } },
    sessionGet: (id) => id === "root" ? record : undefined,
  })
  h.tracker.select("root")
  await flush()
  assert.deepEqual(h.updates.at(-1).main, { cost: 2, read: 15, write: 20, context: 1000, minutes: 25, command: "" })
})

test("tracker keeps token totals when a subagent's messages cannot be read", async (t) => {
  const h = harness(t, async ({ parentID }) => parentID === "root" ? page([child("a")]) : page(), {
    client: { message: { list: async () => { throw new Error("gone") } } },
  })
  h.tracker.select("root")
  await flush()
  assert.deepEqual(h.updates.at(-1).groups, [
    { name: "otros", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10, ...unknown },
  ])
})

test("session switching aborts old requests and discards stale results, including A-B-A", async (t) => {
  let finish
  let signal
  let calls = 0
  const h = harness(t, async ({ parentID }, options) => {
    calls++
    if (calls === 1) {
      signal = options.signal
      // Deliberately ignore abort to verify the generation guard too.
      return new Promise((resolve) => { finish = resolve })
    }
    return parentID === "a" ? page([child("new", 9)]) : page()
  })
  h.tracker.select("a")
  h.tracker.select("b")
  h.tracker.select("a")
  assert.equal(signal.aborted, true)
  finish(page([child("old", 100)]))
  await flush()
  assert.equal(h.resets(), 3)
  assert.deepEqual(h.updates.map((value) => value.cost), [9])
})

test("cleanup removes subscriptions and polling, aborts work, and prevents late updates", async (t) => {
  let finish
  let signal
  let calls = 0
  const h = harness(t, (_input, options) => {
    calls++
    signal = options.signal
    return new Promise((resolve) => { finish = resolve })
  })
  h.tracker.select("root")
  h.listeners.get("session.created")()
  h.tracker.dispose()
  assert.equal(signal.aborted, true)
  assert.equal(h.listeners.size, 0)
  finish(page())
  await flush()
  t.mock.timers.tick(POLL_MS * 2)
  h.tracker.select("other")
  assert.equal(calls, 1)
  assert.equal(h.updates.length, 0)
})
