import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifierFor,
  commandWindowsFromMessages,
  empty,
  formatTokens,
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
      { name: "explore", cost: 3, tokens: 30, sessions: 2, active: 0, read: 10, write: 20 },
      { name: "budget-explorer", cost: 3, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
    ],
  })
  assert.ok(calls.some((input) => input.parentID === "root" && input.cursor === "next"))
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
    groups: [{ name: "otros", cost: 1, tokens: 15, sessions: 1, active: 0, read: 5, write: 10 }],
  })
})

test("walk handles empty usage and rejects failed requests", async () => {
  const client = { session: { list: async () => page() } }
  assert.deepEqual(await walk(client, () => "idle", "root"), empty())
  client.session.list = async ({ parentID }) => parentID === "root" ? page([{ id: "a" }]) : page()
  assert.deepEqual(await walk(client, () => "idle", "root"), {
    ...empty(),
    sessions: 1,
    groups: [{ name: "otros", cost: 0, tokens: 0, sessions: 1, active: 0, read: 0, write: 0 }],
  })
  client.session.list = async () => { throw new Error("offline") }
  await assert.rejects(walk(client, () => "idle", "root"), /offline/)
})

test("formatTokens uses compact thousand and million units", () => {
  assert.equal(formatTokens(10_000_000), "10 M/t")
  assert.equal(formatTokens(14_779_007), "14.8 M/t")
  assert.equal(formatTokens(8_501_000), "8.5 M/t")
  assert.equal(formatTokens(1_500_000), "1.5 M/t")
  assert.equal(formatTokens(3_426_900), "3.4 M/t")
  assert.equal(formatTokens(306_206), "306.2 k/t")
  assert.equal(formatTokens(1500), "1.5 k/t")
  assert.equal(formatTokens(14_779), "14.8 k/t")
  assert.equal(formatTokens(15), "15 t")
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

test("classifier labels command, agent, and other sessions", () => {
  assert.equal(resolveCommandName("explore", ["sai-plan", "sai-explore"]), "sai-explore")
  const classify = classifierFor([{ name: "explore", time: 100 }], (name) => resolveCommandName(name, ["sai-explore"]))
  assert.equal(classify({ time: { created: 150 }, agent: "executor" }), "sai-explore")
  assert.equal(classify({ time: { created: 50 }, agent: "executor" }), "executor")
  assert.equal(classify({ time: { created: 50 }, agent: "explore" }), "explore")
  assert.equal(classify({ agent: "explore", metadata: { command: "sai-build" } }), "sai-build")
  assert.equal(classify({ time: { created: 150 } }), "sai-explore")
  assert.equal(classify({ time: { created: 50 } }), "otros")
})

function harness(t, list, options = {}) {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const listeners = new Map()
  const updates = []
  let resets = 0
  const context = {
    client: { session: { list }, ...(options.client ?? {}) },
    data: {
      session: { status: () => "running" },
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

test("tracker groups sessions under the root command and resolves its full name", async (t) => {
  const calls = []
  const messageList = async (input, options) => {
    calls.push(input)
    assert.equal(options.signal.aborted, false)
    return {
      data: [{
        type: "user",
        time: { created: 1000 },
        text: "InvocationEnvelope:\n  command_name: explore\n  arguments_value: ",
      }],
      cursor: { next: null },
    }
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
    client: { message: { list: messageList } },
    dataLocation: [{ name: "sai-explore" }, { name: "sai-plan" }],
  })
  h.tracker.select("root")
  await flush()
  const last = h.updates.at(-1)
  assert.deepEqual(last.groups, [{
    name: "sai-explore",
    cost: 3,
    tokens: 30,
    sessions: 2,
    active: 2,
    read: 10,
    write: 20,
  }])
  assert.deepEqual(calls[0], { sessionID: "root", type: "user", order: "asc", cursor: undefined })
  // The root messages are fetched once per selected session, not on every poll.
  t.mock.timers.tick(POLL_MS)
  await flush()
  assert.equal(calls.length, 1)
})

test("tracker falls back to agents and applies live command.executed windows", async (t) => {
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
    { name: "budget-explorer", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
    { name: "explore", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
  ])
  includeSecond = true
  h.listeners.get("command.executed")({
    created: 2000,
    data: { name: "sai-explore", sessionID: "root" },
  })
  await flush()
  assert.deepEqual(h.updates.at(-1).groups, [
    { name: "sai-explore", cost: 2, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
    { name: "budget-explorer", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
    { name: "explore", cost: 1, tokens: 15, sessions: 1, active: 1, read: 5, write: 10 },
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
