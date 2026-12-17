// Subagent usage in the session sidebar.
//
// Written in plain JS on purpose. opencode loads published plugins from inside
// node_modules, and its bundled Bun runtime does not apply the JSX transform
// there, so a shipped .tsx never executes. Precompiled output is required, and
// the straightforward compilers either emit the dev JSX runtime or flatten JSX
// props eagerly, which drops Solid's reactivity. So this file is the compiled
// form directly: jsx/jsxs from the production runtime, and getters on every
// prop that reads reactive state, which is what a Solid-aware compiler emits.
//
// The built-in Context widget reports only the session it is attached to, so
// anything a subagent spends is invisible. This walks the child-session tree
// (subagents and their own subagents), groups the usage by the invoking command
// or by agent name (falling back to "otros"), and shows the breakdown above the
// built-in sidebar content, under a block for the viewed session itself, the
// main agent. Every figure is the average per subagent of the group: multiply
// by the session count for the group's total. Those totals are additive with
// Context, not inclusive: Context is this session, Subagents is everything it
// spawned.

import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { jsx, jsxs } from "@opentui/solid/jsx-runtime"
import { empty, formatMinutes, formatTokens, perSession, trackUsage } from "./usage.js"

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

function SubagentUsage(context, props) {
  const [usage, setUsage] = createSignal(empty())
  const [ready, setReady] = createSignal(false)
  const tracker = trackUsage(context, (next) => {
    setUsage(next)
    setReady(true)
  }, () => setReady(false))
  createEffect(() => tracker.select(props.sessionID))
  onCleanup(() => tracker.dispose())

  return jsxs("box", {
    children: [
      jsx(Show, {
        get when() {
          return ready() && usage().main
        },
        get children() {
          return jsxs("box", {
            children: [
              jsx("text", {
                get fg() {
                  return context.theme.text.base
                },
                children: jsx("b", { children: "Main agent" }),
              }),
              jsx("box", {
                get children() {
                  const main = usage().main
                  // Like a subagent's name line: the command, then the running
                  // time, which stands alone when the session ran no command.
                  const facts = [main.command, formatMinutes(main.minutes)].filter(Boolean)
                  return [
                    ...(facts.length
                      ? [jsx("text", {
                          get fg() {
                            return context.theme.text.muted
                          },
                          children: facts.join(" - "),
                        })]
                      : []),
                    jsx("text", {
                      get fg() {
                        return context.theme.text.muted
                      },
                      children: `↓${formatTokens(main.read)} ↑${formatTokens(main.write)}`,
                    }),
                  ]
                },
              }),
            ],
          })
        },
      }),
      // A blank line keeps the two blocks apart; it belongs to neither.
      jsx(Show, {
        get when() {
          return ready() && usage().main && usage().sessions > 0
        },
        get children() {
          return jsx("text", { children: " " })
        },
      }),
      jsx(Show, {
        get when() {
          return ready() && usage().sessions > 0
        },
        get children() {
          return jsxs("box", {
            children: [
              jsx("text", {
                get fg() {
                  return context.theme.text.base
                },
                children: jsx("b", { children: "Subagents" }),
              }),
              jsx("box", {
                get children() {
                  return usage().groups.flatMap((group) => {
                    const each = perSession(group)
                    const time = formatMinutes(each.minutes)
                    const cost = group.cost > 0 ? ` - ${money.format(each.cost)}` : ""
                    const size = each.context === null ? "" : `${formatTokens(each.context)} `
                    return [
                      jsx("text", {
                        get fg() {
                          return context.theme.text.muted
                        },
                        children: [`${group.sessions} ${group.name}`, time].filter(Boolean).join(" - "),
                      }),
                      jsx("text", {
                        get fg() {
                          return context.theme.text.muted
                        },
                        children: `  ${size}↓${formatTokens(each.read)} ↑${formatTokens(each.write)}${cost}`,
                      }),
                    ]
                  })
                },
              }),
            ],
          })
        },
      }),
    ],
  })
}

export default Plugin.define({
  id: "subagent-usage",
  setup(context) {
    return context.ui.slot({
      prepend: "sidebar.content",
      render: (props) => SubagentUsage(context, props),
    })
  },
})
