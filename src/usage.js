export const POLL_MS = 2000
export const OTHER_GROUP = "otros"

export const empty = () => ({ cost: 0, tokens: 0, sessions: 0, active: 0, groups: [] })

function readTokens(tokens) {
  return (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0)
}

function writeTokens(tokens) {
  return (tokens?.output ?? 0) + (tokens?.reasoning ?? 0) + (tokens?.cache?.write ?? 0)
}

function totalTokens(tokens) {
  return readTokens(tokens) + writeTokens(tokens)
}

function trimNumber(value) {
  return String(Math.round(value * 10) / 10)
}

// Keep token figures compact: thousands below ten million, millions above.
// The unit is attached to the figure; every figure in the block is a number
// of tokens.
export function formatTokens(value) {
  const tokens = Math.max(0, Number(value) || 0)
  if (tokens >= 1_000_000) return `${trimNumber(tokens / 1_000_000)}M`
  if (tokens >= 1_000) return `${trimNumber(tokens / 1_000)}k`
  return `${Math.round(tokens)}`
}

// Running time in whole minutes; nothing shorter than one is worth a decimal.
export function formatMinutes(value) {
  if (value === null || value === undefined) return ""
  return value < 1 ? "<1 min" : `${Math.round(value)} min`
}

function cleanCommand(value) {
  if (typeof value !== "string") return ""
  const token = value.trim().replace(/^\/+/, "").split(/\s+/, 1)[0]
  return token || ""
}

function explicitCommandOf(session) {
  const metadata = session?.metadata
  const candidates = [
    session?.command,
    metadata?.command,
    metadata?.commandName,
    metadata?.command_name,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const name = cleanCommand(candidate)
      if (name) return name
    } else if (candidate && typeof candidate === "object" && typeof candidate.name === "string") {
      const name = cleanCommand(candidate.name)
      if (name) return name
    }
  }
  return ""
}

function agentOf(session) {
  if (typeof session?.agent === "string" && session.agent.trim()) return session.agent.trim()
  if (typeof session?.title === "string") {
    const match = session.title.match(/@(\w+) subagent/)
    if (match) return match[1]
  }
  return ""
}

export function defaultGroupOf(session) {
  return explicitCommandOf(session) || agentOf(session) || OTHER_GROUP
}

export function resolveCommandName(name, commandNames = []) {
  const id = cleanCommand(name)
  if (!id) return ""
  if (commandNames.includes(id)) return id
  const suffix = commandNames
    .filter((candidate) => candidate.endsWith(`-${id}`) || candidate.endsWith(`:${id}`) || candidate.endsWith(`_${id}`))
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
  return suffix[0] ?? id
}

function textOfMessage(message) {
  if (!message || typeof message !== "object") return ""
  if (typeof message.text === "string") return message.text
  if (typeof message.data === "string") {
    try {
      const parsed = JSON.parse(message.data)
      if (typeof parsed?.text === "string") return parsed.text
    } catch {}
  }
  if (typeof message.data?.text === "string") return message.data.text
  return ""
}

function commandFromMessage(message) {
  if (!message || typeof message !== "object") return ""
  const metadata = message.metadata ?? (typeof message.data === "object" ? message.data?.metadata : undefined)
  for (const key of ["command", "commandName", "command_name"]) {
    const value = metadata?.[key] ?? message[key]
    if (typeof value === "string") {
      const name = cleanCommand(value)
      if (name) return name
    } else if (value && typeof value === "object") {
      const name = cleanCommand(value.name)
      if (name) return name
    }
  }
  const text = textOfMessage(message)
  const envelope = text.match(/InvocationEnvelope:\s*\n\s*command_name:[ \t]*([^\s\n]+)/i)
  if (envelope) return cleanCommand(envelope[1])
  const displayText = typeof metadata?.displayText === "string" ? metadata.displayText : ""
  for (const candidate of [displayText, text]) {
    const slash = candidate.match(/^\/([A-Za-z0-9][\w-]*)(?:\s|$)/)
    if (slash) return cleanCommand(slash[1])
  }
  return ""
}

export function commandWindowsFromMessages(messages = []) {
  const windows = []
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    if (message.type && message.type !== "user" && message.role !== "user") continue
    const name = commandFromMessage(message)
    if (!name) continue
    const time = message.time?.created ?? message.created ?? message.createdAt ?? 0
    windows.push({ name, time })
  }
  return windows.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
}

export function classifierFor(windows = [], resolve = (name) => name) {
  const sorted = windows
    .filter((entry) => entry && typeof entry.name === "string" && entry.name)
    .slice()
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0))

  return (session) => {
    // An agent name says more about a subagent than the command that happened
    // to be running, so agents keep their own groups and the command only
    // names sessions with no agent of their own.
    const agent = agentOf(session)
    if (agent) return agent
    const explicit = explicitCommandOf(session)
    if (explicit) return resolve(explicit)
    const createdAt = session?.time?.created
    if (createdAt !== undefined) {
      let active
      for (const window of sorted) {
        if ((window.time ?? 0) <= createdAt && (!active || (window.time ?? 0) >= (active.time ?? 0))) {
          active = window
        }
      }
      if (active) return resolve(active.name)
    } else if (sorted.length > 0) {
      return resolve(sorted[sorted.length - 1].name)
    }
    return OTHER_GROUP
  }
}

// The context size of a session is what the built-in Context widget reports:
// every token of its last assistant step, the conversation as the model last
// received it. Null when the session never completed a step.
function contextOf(message) {
  const tokens = message?.tokens
  return tokens ? totalTokens(tokens) : null
}

function createdOf(message) {
  const created = message?.time?.created
  return typeof created === "number" ? created : null
}

// A session record says nothing about how long it ran or how much context it
// reached, so each subagent is described with three single-message reads: its
// first message, its last, and its last assistant step. Elapsed is milliseconds
// between the first and the last; either figure is null when unknown.
export async function describeSession(client, sessionID, signal) {
  const list = client?.message?.list
  if (typeof list !== "function") return null
  const last = (options) => list({ sessionID, limit: 1, order: "desc", ...options }, { signal })
  const [first, latest, assistant] = await Promise.all([
    list({ sessionID, limit: 1, order: "asc" }, { signal }),
    last(),
    last({ type: "assistant" }),
  ])
  const start = createdOf(first?.data?.[0])
  const end = createdOf(latest?.data?.[0])
  return {
    context: contextOf(assistant?.data?.[0]),
    elapsed: start === null || end === null ? null : Math.max(0, end - start),
    lastMessageAt: end,
  }
}

// A subagent that never reported a figure is left out of that figure's average.
function measuresOf(info) {
  return {
    context: info?.context ?? 0,
    contextSessions: info?.context == null ? 0 : 1,
    elapsed: info?.elapsed ?? 0,
    elapsedSessions: info?.elapsed == null ? 0 : 1,
  }
}

// Every figure shown is per subagent: a group's totals are shared out over the
// sessions behind each one, so eight explorers read as one typical explorer.
export function perSession(group) {
  const share = (total, count) => (count > 0 ? total / count : null)
  const sessions = Math.max(1, group.sessions)
  const elapsed = share(group.elapsed, group.elapsedSessions)
  return {
    cost: group.cost / sessions,
    read: group.read / sessions,
    write: group.write / sessions,
    context: share(group.context, group.contextSessions),
    minutes: elapsed === null ? null : elapsed / 60_000,
  }
}

// Groups are ordered by their most recent subagent's last message, newest
// first; groups without any message timestamp come last.
function compareLastMessage(a, b) {
  if (a.lastMessageAt == null) return b.lastMessageAt == null ? 0 : 1
  if (b.lastMessageAt == null) return -1
  return b.lastMessageAt - a.lastMessageAt
}

function sortGroups(groups) {
  return groups.sort((a, b) =>
    compareLastMessage(a, b) ||
    b.cost - a.cost ||
    b.tokens - a.tokens ||
    a.name.localeCompare(b.name))
}

const describeNothing = async () => null

// V2 returns a SessionsResponse directly and rejects on HTTP/transport errors.
// Follow every page: session.list defaults to only the newest 50 sessions.
// infoOf, when given, returns the messages-derived detail of a child session.
export async function walk(client, status, sessionID, signal, seen = new Set(), groupOf = defaultGroupOf, infoOf = describeNothing) {
  seen.add(sessionID)
  const total = empty()
  const groups = new Map()
  const addGroup = (name, usage) => {
    let group = groups.get(name)
    if (!group) {
      group = { name, cost: 0, tokens: 0, sessions: 0, active: 0, read: 0, write: 0, context: 0, contextSessions: 0, elapsed: 0, elapsedSessions: 0, lastMessageAt: null }
      groups.set(name, group)
    }
    group.cost += usage.cost
    group.tokens += usage.tokens
    group.sessions += usage.sessions
    group.active += usage.active
    group.read += usage.read
    group.write += usage.write
    group.context += usage.context
    group.contextSessions += usage.contextSessions
    group.elapsed += usage.elapsed
    group.elapsedSessions += usage.elapsedSessions
    if (usage.lastMessageAt != null && (group.lastMessageAt == null || usage.lastMessageAt > group.lastMessageAt)) {
      group.lastMessageAt = usage.lastMessageAt
    }
  }
  let cursor
  do {
    signal?.throwIfAborted()
    const page = await client.session.list({ parentID: sessionID, cursor }, { signal })
    signal?.throwIfAborted()
    const totals = await Promise.all(page.data.map(async (child) => {
      // Guard both traversal and accounting against cycles or duplicate records.
      if (seen.has(child.id)) return empty()
      seen.add(child.id)
      const nested = await walk(client, status, child.id, signal, seen, groupOf, infoOf)
      const info = await infoOf(child, signal)
      signal?.throwIfAborted()
      const own = {
        cost: child.cost ?? 0,
        tokens: totalTokens(child.tokens),
        sessions: 1,
        active: status(child.id) === "running" ? 1 : 0,
        read: readTokens(child.tokens),
        write: writeTokens(child.tokens),
        ...measuresOf(info),
        lastMessageAt: info?.lastMessageAt ?? null,
      }
      const groupName = groupOf(child) || OTHER_GROUP
      addGroup(groupName, own)
      for (const group of nested.groups) addGroup(group.name, group)
      return {
        cost: own.cost + nested.cost,
        tokens: own.tokens + nested.tokens,
        sessions: 1 + nested.sessions,
        active: own.active + nested.active,
      }
    }))
    for (const nested of totals) {
      total.cost += nested.cost
      total.tokens += nested.tokens
      total.sessions += nested.sessions
      total.active += nested.active
    }
    cursor = page.cursor.next
  } while (cursor)
  total.groups = sortGroups([...groups.values()])
  return total
}

async function loadUserMessages(context, sessionID, signal) {
  const list = context?.client?.message?.list
  if (typeof list === "function") {
    const messages = []
    let cursor
    do {
      signal?.throwIfAborted()
      // The cursor carries the sort, and the server rejects it next to order,
      // while the type filter has to be repeated. A cursor is only an anchor:
      // one to go forward comes back even after the last page, which is empty.
      const page = await list({ sessionID, type: "user", ...(cursor ? { cursor } : { order: "asc" }) }, { signal })
      signal?.throwIfAborted()
      if (Array.isArray(page?.data)) messages.push(...page.data)
      const next = page?.cursor?.next
      cursor = next && next !== cursor ? next : undefined
    } while (cursor)
    if (messages.length > 0) return messages
  }
  try {
    const cached = context?.data?.session?.message?.list?.(sessionID)
    return Array.isArray(cached) ? cached : []
  } catch {
    return []
  }
}

function commandNameOf(entry) {
  if (typeof entry === "string") return cleanCommand(entry)
  if (entry && typeof entry.name === "string") return cleanCommand(entry.name)
  return ""
}

async function loadCommandNames(context, signal) {
  let names = []
  try {
    const list = context?.data?.location?.command?.list
    if (typeof list === "function") {
      const values = list(context?.location) ?? list()
      if (Array.isArray(values)) names = values.map(commandNameOf).filter(Boolean)
    }
  } catch {}
  if (names.length === 0 && typeof context?.client?.command?.list === "function") {
    try {
      const input = context.location ? { location: context.location } : {}
      const response = await context.client.command.list(input, { signal })
      signal?.throwIfAborted()
      const values = Array.isArray(response) ? response : response?.data
      if (Array.isArray(values)) names = values.map(commandNameOf).filter(Boolean)
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }
  return names
}

function mergeWindows(existing, incoming) {
  const merged = [...existing, ...incoming].sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
  return merged
}

// Each mounted sidebar owns its tracker, so tabs never share displayed totals.
export function trackUsage(context, update, reset) {
  let sessionID = ""
  let generation = 0
  let disposed = false
  let running = false
  let queued = false
  let controller
  let commands = []
  let commandNames = []
  let commandsLoaded = false
  let details = new Map()

  const statusOf = (id) => context.data.session.status(id)

  // Messages of a subagent are re-read on every poll while it runs, and after
  // that only when its record changes, so polling leaves finished subagents
  // alone. A read that fails is cached as "unknown" for that same record rather
  // than retried every poll.
  async function detailOf(session, signal) {
    const running = statusOf(session.id) === "running"
    const stamp = JSON.stringify([session.time?.updated, session.tokens, session.cost])
    const cached = details.get(session.id)
    if (!running && cached && cached.stamp === stamp) return cached.info
    const info = await describeSession(context.client, session.id, signal).catch((error) => {
      if (signal?.aborted) throw error
      return null
    })
    if (!signal?.aborted) details.set(session.id, { stamp, info })
    return info
  }

  // The viewed session itself, for the block shown above its subagents. It is
  // a group of a single session, so every figure is its own; a session that
  // cannot be read leaves the block out.
  async function mainOf(signal) {
    let record
    const get = context.client?.session?.get
    try {
      record = typeof get === "function"
        ? await get({ sessionID }, { signal })
        : context.data?.session?.get?.(sessionID)
    } catch (error) {
      if (signal?.aborted) throw error
    }
    if (!record) return null
    const info = await detailOf(record, signal)
    return {
      ...perSession({
        sessions: 1,
        cost: record.cost ?? 0,
        read: readTokens(record.tokens),
        write: writeTokens(record.tokens),
        ...measuresOf(info),
      }),
      // The main agent runs the command invoked most recently in the session;
      // a session that names one but shows no invocation falls back to that.
      command: resolveCommandName(commands[commands.length - 1]?.name ?? explicitCommandOf(record), commandNames),
    }
  }

  function hasMessageSource() {
    return typeof context?.client?.message?.list === "function" ||
      typeof context?.data?.session?.message?.list === "function"
  }

  async function loadCommands(signal) {
    const messages = await loadUserMessages(context, sessionID, signal)
    signal?.throwIfAborted()
    const names = await loadCommandNames(context, signal)
    signal?.throwIfAborted()
    commands = mergeWindows(commands, commandWindowsFromMessages(messages))
    commandNames = names
    commandsLoaded = true
  }

  async function refresh() {
    if (disposed || !sessionID) return
    if (running) {
      queued = true
      return
    }
    running = true
    const target = generation
    controller = new AbortController()
    try {
      if (!commandsLoaded) {
        if (!hasMessageSource()) {
          commandsLoaded = true
        } else {
          try {
            await loadCommands(controller.signal)
          } catch (error) {
            if (controller.signal.aborted) throw error
            commandsLoaded = true
          }
        }
      }
      const resolve = (name) => resolveCommandName(name, commandNames)
      const groupOf = classifierFor(commands, resolve)
      const [next, main] = await Promise.all([
        walk(context.client, statusOf, sessionID, controller.signal, new Set(), groupOf, detailOf),
        mainOf(controller.signal),
      ])
      if (!disposed && target === generation) update({ ...next, main })
    } catch {
      // Preserve the last good value; do not turn an API failure into zero usage.
      controller.abort()
    } finally {
      running = false
      if (queued && !disposed) {
        queued = false
        void refresh()
      }
    }
  }

  const onCommand = (event) => {
    const data = event?.data ?? event?.properties ?? event
    if (!data || data.sessionID !== sessionID) return
    const name = cleanCommand(data.name)
    if (!name) return
    commands = mergeWindows(commands, [{
      name,
      time: event?.created ?? data.time ?? Date.now(),
    }])
    commandsLoaded = true
    void refresh()
  }

  const timer = setInterval(() => void refresh(), POLL_MS)
  const off = [
    ...["session.created", "session.deleted", "session.usage.updated", "session.status.updated"]
      .map((type) => context.data.on(type, () => void refresh())),
  ]
  try {
    off.push(context.data.on("command.executed", onCommand))
  } catch {}

  return {
    select(id) {
      if (disposed || id === sessionID) return
      sessionID = id
      generation += 1
      commands = []
      commandNames = []
      commandsLoaded = false
      details = new Map()
      reset()
      controller?.abort()
      void refresh()
    },
    dispose() {
      disposed = true
      clearInterval(timer)
      off.forEach((unsubscribe) => unsubscribe())
      controller?.abort()
    },
  }
}
