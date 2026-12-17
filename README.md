# opencode-subagent-usage

## Fork details

This is a fork of
[JLegends/opencode-subagent-usage](https://github.com/JLegends/opencode-subagent-usage).
Changes from upstream:

- Support OpenCode V2
  ([JLegends/opencode-subagent-usage#2](https://github.com/JLegends/opencode-subagent-usage/pull/2))
- Per-subagent averages instead of group totals, plus the context size and the
  running time of each subagent group, and a Main agent block for the viewed
  session (see [What it shows](#what-it-shows))
- Subagents are grouped by their agent even when a command was running; the
  command is shown in the Main agent block instead
- Fixed reading the session's user messages page by page. On OpenCode 2.5 the
  lookup failed on the second page, which silently disabled command detection

The npm package is still upstream's V1 release, so install this fork from a
local checkout (see [Development](#development)).

A TUI sidebar widget for [opencode](https://opencode.ai) that shows the cost,
token usage, context size, and running time of the **subagent (child) sessions**
a session spawned, averaged per subagent, next to the tokens, running time, and
command of the session itself.

opencode's built-in **Context** block only reports the session it is attached to.
Anything a subagent spends never appears there, so on subagent-heavy work the
number you see can be a small fraction of what was actually billed.

```
Main agent                 <- this plugin
sai-build - 96 min
↓8.7M ↑142.5k

Subagents                  <- this plugin
8 budget-explorer - 3 min
  73.5k ↓425k ↑10k
2 sai-2-design-worker - 14 min
  96.4k ↓1.99M ↑18.3k - $0.12
1 otros
  ↓500k ↑12k
Context                    <- built-in
96,410 tokens
48% used
$0.90 spent
```

In that example the subagents cost about $0.24 in total (two design workers at
$0.12 each), none of which Context shows. Real numbers vary with how much a
workflow fans out; the point is that the difference is invisible without this.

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

Two blocks are shown. **Main agent** is the session being viewed:

```text
Main agent
[<command> - ] [<time> min]
↓<read> ↑<write>
```

- **command** - the slash command invoked most recently in the session, resolved
  against the location's available commands. It shares its line with the
  running time, like a subagent's name; when the session has run none, the line
  shows the time alone.
- **read** (`↓`) - the session's own input plus cache read tokens.
- **write** (`↑`) - the session's own output, reasoning, and cache write tokens.
- **time** - minutes between the session's first and last message, in whole
  minutes, left out until the session has messages.

These are the session's own figures, not averages, and they start at the margin
while the subagent lines are indented. The block is hidden when the session
cannot be read.

A blank line below it separates it from **Subagents**, which breaks the child
sessions down and hides itself when a session has none. Its usage is grouped
into two lines per agent or subcommand:

```text
<sessions> <name> - [<time> min]
  [<context>] ↓<read> ↑<write> - [$cost]
``

Every figure is an **average per subagent** of the group: the group's total
divided by the number of sessions in it. In the example above, a typical
`sai-2-design-worker` subagent reached a context of about 96 thousand tokens,
read 1.99M, wrote 18.3k, cost $0.12, and ran 14 minutes. Multiply any figure by
the session count for the group's total.

- **agent groups** - child sessions are grouped by their `agent` name (or an
  `@agent subagent` title). The agent wins even when a slash command was running
  in the session when the subagent started, so a workflow's workers keep a row
  each instead of collapsing into one row for the command.
- **command groups** - a child session with no agent of its own is grouped
  under the slash command it names or that was invoked when it was created.
  Commands are detected from `command.executed` events and from user-message
  command envelopes/metadata; the command name is resolved against the
  location's available commands. Sessions with nothing identifying them go to
  `otros`.
- **sessions** - number of child sessions in the group, counted recursively
  (subagents and any subagents they spawned).
- **context** (`k`, `M`) - the size of the conversation as the model last
  received it: every token of the subagent's last assistant step, which is the
  definition the built-in Context widget uses. It leads the second line and is
  averaged over the subagents that completed a step; it is omitted when none
  did.
- **read** (`↓`) - averaged input plus cache read tokens.
- **write** (`↑`) - averaged output, reasoning, and cache write tokens.
- **spent** - averaged `cost` of the group, appended to the tokens line only
  when it is not `$0.00`.
- **time** - minutes between the subagent's first and last message, in whole
  minutes (`<1 min` below one minute), averaged over the group.
- **tokens** - formatted compactly with `k` for thousands and `M` for
  millions, attached to the figure with no space (`1.99M`, `18.3k`), since
  every figure in the block is a number of tokens. Arrows stay attached to
  their value.

Groups are ordered by the timestamp of their most recent subagent's last
message, newest first; groups without any message timestamp come after them.
Ties fall back to total cost, then tokens, then name. The block hides itself
when a session has no subagents.

The totals behind these averages are **additive with Context, not inclusive**.
Context is the session you are viewing; Subagents is everything it spawned.
Add them for the true session total.

Token counts follow the same definition the built-in Context widget uses, which
includes cache reads. On long sessions cache reads usually dominate, so the
token number can look much larger than the raw conversation size.

## How it works

For the session currently displayed in the sidebar, it first reads that
session's own record (`client.session.get`) and its first and last message for
the Main agent block. It also reads the session's user messages page by page,
asking for the first page by order and the next ones by cursor (and listens
for `command.executed`) to locate command invocations, then calls
`client.session.list({ parentID: sessionID })`, follows every pagination
cursor, sums each child's `cost` and `tokens` into its command or agent group,
then recurses into each child. For every child it also reads three single
messages - the first, the last, and the last assistant step - to derive its
running time, context size, and the last-message timestamp used to order the
groups. Message reads are repeated on every poll only
while the session or subagent is running; once it stops they repeat only if its
record changes. Data refreshes every 2 seconds and on V2 `session.created`,
`session.deleted`, `session.usage.updated`, and `session.status.updated`
events. A `seen` set guards against cycles and double counting.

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
