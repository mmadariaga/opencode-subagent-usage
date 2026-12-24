# subagent-usage for Claude Code

A mod that shows, in a pane beside the chat, the tokens, context size, cost and
running time of the subagents of a session, averaged per agent type, next to the
figures of the main agent. It is the Claude Code counterpart of
[`../opencode`](../opencode).

## Run

Install it for every session, from the repository root:

```sh
claude plugin marketplace add "$PWD"
claude plugin install subagent-usage@subagent-usage
```

The marketplace is a local folder, so the mod is read from the repository: after
changing the code, run `/reload-plugins` or start a new session. To try it without
installing, use `claude --plugin-dir /path/to/this/folder`.

`/subagent-usage` opens the pane. It also opens by itself on terminals wide
enough to seat it.

## What it shows

```text
Main agent
sai-build - 96 min
opus-5.6 high
112k ↓8.7M ↑142.5k - $4.10

Subagents
8 budget-explorer - 3 min
  haiku-5.5 low
  73.5k ↓425k ↑10k - $0.08
```

- The model and effort are those of the last request; a group that ran on
  several lists each one.
- `↓` is input plus cache reads; `↑` is output plus cache writes.
- Subagent figures are averages per subagent of the type, nested ones included.
- Context is the engine's `tokenCount`: the last request's input plus all the
  subagent's output, so it reads slightly higher than in the opencode plugin.
- Cost is the same client-side estimate `/cost` shows.
- Main agent tokens are summed as each turn ends.
- Main agent cost is the session cost minus that of the subagents seen, so it
  also carries the spend of subagents that ran before the mod was loaded.

Figures are collected while the mod is loaded and are restored by `--resume`.
`/clear` resets them. Earlier activity is not reconstructed.

## Development

```sh
claude plugin validate .
claude plugin test .
```
