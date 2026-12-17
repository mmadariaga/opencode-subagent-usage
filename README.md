# opencode-subagent-usage

## Fork details

This is a fork of
[JLegends/opencode-subagent-usage](https://github.com/JLegends/opencode-subagent-usage).
Changes from upstream:

- Support OpenCode V2
  ([JLegends/opencode-subagent-usage#2](https://github.com/JLegends/opencode-subagent-usage/pull/2))
- Per-subagent averages instead of group totals, plus the context size and the
  running time of each subagent group (see [What it shows](#what-it-shows))

The npm package is still upstream's V1 release, so install this fork from a
local checkout (see [Development](#development)).

A TUI sidebar widget for [opencode](https://opencode.ai) that shows the cost,
token usage, context size, and running time of the **subagent (child) sessions**
a session spawned, averaged per subagent.

opencode's built-in **Context** block only reports the session it is attached to.
Anything a subagent spends never appears there, so on subagent-heavy work the
number you see can be a small fraction of what was actually billed.

```
Subagents                  <- this plugin
10 sai-explore - $0.12 - 14 min
  96,410 tokens ↓1.99 M ↑18.3 k
8 budget-explorer - 3 min
  73,532 tokens ↓425 k ↑10 k
1 otros
  ↓500 k ↑12 k
Context                    <- built-in
96,410 tokens
48% used
$0.90 spent
```

In that example the session's real total was about $1.20 more than Context
(the ten `sai-explore` subagents at $0.12 each). Real numbers vary with how
much a workflow fans out; the point is that the difference is invisible without
this.

## Install

For **OpenCode V2**, add the package to the `plugins` array in
`~/.config/opencode/cli.json` (or `$XDG_CONFIG_HOME/opencode/cli.json`):

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["opencode-subagent-usage"]
}
```

Preserve any existing settings and plugin entries. Restart the TUI afterwards.
CLI configuration is global in V2; there is no project-local `cli.json`.

This is a CLI-only package: configure it in `cli.json`, not `opencode.json`.
It runs in your terminal even when connected to a remote OpenCode server.

### Upgrading from V1

This implementation targets V2 only. OpenCode can migrate supported global
`tui.json` settings when `cli.json` is absent, but V1 plugin code itself is not
compatible with V2. Verify that this package appears in `cli.json` under
`plugins`, replacing any explicit pin to the V1 release. Keep using package
version `0.1.1` if you still run OpenCode V1.

## What it shows

Usage is grouped into two lines per subcommand or agent:

```text
<sessions> <name> - [$cost] - [<time> min]
  [<context> tokens] ↓<read> ↑<write>
```

Every figure is an **average per subagent** of the group: the group's total
divided by the number of sessions in it. In the example above, a typical
`sai-explore` subagent reached a context of 96,410 tokens, read 1.99 M, wrote
18.3 k, cost $0.12, and ran 14 minutes. Multiply any figure by the session
count for the group's total.

- **command groups** - child sessions created during an invoked slash command
  are grouped under that command's name (for example `10 sai-explore`).
  Commands are detected from `command.executed` events and from user-message
  command envelopes/metadata; the command name is resolved against the
  location's available commands.
- **agent groups** - when no command applies, child sessions are grouped by
  their `agent` name (or an `@agent subagent` title). Sessions with nothing
  identifying them go to `otros`.
- **sessions** - number of child sessions in the group, counted recursively
  (subagents and any subagents they spawned).
- **context** (`tokens`) - the size of the conversation as the model last
  received it: every token of the subagent's last assistant step, which is the
  definition the built-in Context widget uses. It is averaged over the
  subagents that completed a step and omitted when none did.
- **read** (`↓`) - averaged input plus cache read tokens.
- **write** (`↑`) - averaged output, reasoning, and cache write tokens.
- **spent** - averaged `cost` of the group, shown on the first line only when
  it is not `$0.00`.
- **time** - minutes between the subagent's first and last message, in whole
  minutes (`<1 min` below one minute), averaged over the group.
- **tokens** - formatted compactly without a unit, since every figure in the
  block is a number of tokens: thousands as `k` and millions as `M`. The
  context size is written the way the built-in Context widget writes it, so
  its separators follow the host locale (`96,410 tokens` in an English locale,
  `96.410 tokens` in a Spanish one). Arrows stay attached to their value.

Groups are ordered by total cost, then tokens, then name. The block hides
itself when a session has no subagents.

The totals behind these averages are **additive with Context, not inclusive**.
Context is the session you are viewing; Subagents is everything it spawned.
Add them for the true session total.

Token counts follow the same definition the built-in Context widget uses, which
includes cache reads. On long sessions cache reads usually dominate, so the
token number can look much larger than the raw conversation size.

## How it works

For the session currently displayed in the sidebar, it reads the session's user
messages (and listens for `command.executed`) to locate command invocations,
then calls `client.session.list({ parentID: sessionID })`, follows every
pagination cursor, sums each child's `cost` and `tokens` into its command or
agent group, then recurses into each child. For every child it also reads three
single messages - the first, the last, and the last assistant step - to derive
its running time and context size. Those reads are repeated on every poll only
while a subagent is running; once it stops they repeat only if its record
changes. Data refreshes every 2 seconds and
on V2 `session.created`, `session.deleted`, `session.usage.updated`, and
`session.status.updated` events. A `seen` set guards against cycles and double
counting.

No network calls are made beyond OpenCode's own API client, using the connected
server (local or remote). Nothing is written to disk by this plugin, and no
session data is sent to a third-party service. Requests are cancelled when the
sidebar changes sessions or unmounts; failed refreshes keep the last good totals.

### Why the source is plain JS

`src/subagent-usage.js` is hand-written, not compiled from JSX, and that is
deliberate. opencode loads published plugins from inside `node_modules`, and its
bundled Bun runtime does not apply the JSX transform to files there, so a
shipped `.tsx` is never executed - it fails silently and the plugin simply never
appears. Building the JSX ahead of time does not solve it either: the common
compilers either emit the *dev* JSX runtime, or flatten JSX props eagerly and
drop Solid's reactivity. So the file is written directly in the shape a
Solid-aware compiler would produce: `jsx`/`jsxs` from the production runtime,
with getters on every prop that reads reactive state.

The practical consequence is that this package has no build step and no
UI dependencies other than the `solid-js` and `@opentui/solid` the host
already provides. `@opencode/plugin` supplies the V2 plugin definition API.

## Requirements

- OpenCode `>= 2.0.16 < 3` with its terminal client
- Host-provided OpenTUI `>= 0.5.8` and Solid `^1.9.0`
- A model provider that reports cost, for the `spent` figure to be meaningful

## Tuning

In the source:

- `POLL_MS` in `src/usage.js` - refresh interval, default `2000`
- `prepend: "sidebar.content"` in `src/subagent-usage.js` - places the block
  before the built-in sidebar content. V2 uses named slot placement rather than
  V1's numeric slot order.

## Development

For a local checkout, add its absolute directory path to `plugins` in
`cli.json`. The root `tui.js` is required for OpenCode's local-directory loader;
the package's `./tui` export alone only covers loading by package name.

```sh
npm install
npm run check
npm test
npm run test:tui # requires Bun >= 1.3; renders with OpenTUI's test renderer
```

Tests cover paginated recursive totals, grouping by command/agent/`otros`,
per-subagent averages, context size and running time read from single messages
and cached across polls, command-envelope parsing, token formatting, cycle
protection, V2 event refreshes, polling, API failures, session-switch races, and
cleanup. The TUI
smoke test also checks the package entrypoint, real rendering, reactive session
switching, and component cleanup.

The Subagents figures are descendants of the session being viewed. To see a
subagent's spend here, view its parent session; a child with no subagents of its
own does not show the block.

## Notes

- Costs come from opencode's own session records. A sum computed against the
  raw database can differ slightly (well under a percent) because the two are
  read at different moments.
- If you want the upstream fix rather than a plugin, see
  [anomalyco/opencode#45417](https://github.com/anomalyco/opencode/issues/45417)
  (session cost excludes subagent cost) and
  [#47822](https://github.com/anomalyco/opencode/issues/47822) /
  [#48548](https://github.com/anomalyco/opencode/issues/48548).

## Not affiliated

This project is not built by the opencode team and is not affiliated with it in
any way. "opencode" is used only to describe what it plugs into.

## License

MIT
