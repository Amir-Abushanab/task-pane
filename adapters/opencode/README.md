# task-pane for OpenCode

The agent's task list beside an OpenCode v2 session: in the sidebar, in a session panel you edit with the keyboard, and in the shared tmux pane (`task-pane watch`). A cheap side model call (the *tracker*) infers the list from a digest of the conversation, so the agent makes no tool calls for it and gets nothing added to its context. Your edits (reorder, nest, check off, reword, add, delete, "do next") reach the agent as one short note at its next step.

Built and checked against **OpenCode 2.5.1** (plugin API v2). V1 plugin hosts are not supported.

## Install

The plugin is this directory. Add it to `plugins` in an OpenCode config: your global `~/.config/opencode/opencode.jsonc`, or a project's `.opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["/path/to/task-pane/adapters/opencode"]
}
```

One entry loads both parts: the server part (`.` → `src/server.ts`) and the TUI part (`./tui` → `src/tui.tsx`). It needs `pnpm install` at the repo root once, so `@task-pane/core` resolves. Nothing else to install: OpenCode supplies Solid and OpenTUI and compiles the `.tsx` itself.

Options (object form, all optional):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/task-pane/adapters/opencode",
      "options": {
        "model": "opencode-go/claude-haiku-5-5", // the tracker's model; default: picked, see below
        "command": "my-llm --json",              // or ask through a shell command (prompt on stdin)
        "every": 4, "gapMs": 30000,              // tracker rule: every 4 tool calls and 30 s
        "debounceMs": 1500,                      // edits wait this long for more before going to a working agent
        "askTimeoutMs": 20000,                   // per tracker try, before the next model
        "sidebarRows": 12,                       // rows in the sidebar before "+N more"
        "openKey": "<leader>k",                  // opens the panel
        "keys": { "check": ["c"] }               // panel keys, same action names as the tmux pane
      }
    }
  ]
}
```

`TASK_PANE_OPENCODE_MODEL` and `TASK_PANE_OPENCODE_COMMAND` set the first two from the environment. `TASK_PANE_HOME` moves the session files (default `~/.task-pane`).

## Use

- **Sidebar**: progress (`3/7 ▰▰▰▱▱▱▱▱`), then the rows: `✔` done, `▶` in progress (bold), `○` open, `▾/▸` a task with subtasks and its count, bold with `new` for what the tracker added since you last looked, `•` for tasks you added. Queued edits, tracker errors and "tracking…" show under it.
- **Panel**: `/tasks` or `ctrl+x k` (`<leader>k`), or "Tasks: open the task panel" in the command palette. Keys (the tmux pane's defaults):

  | key | does |
  |---|---|
  | `↑↓` / `j k`, `g G` | move, first/last |
  | `⌥↑↓` / `⇧↑↓` / `K J` | reorder |
  | `tab` / `⇧tab` (`⌥→ ⌥←`) | nest under the task above / lift out |
  | `←` `→` | fold (or go to the parent) / unfold |
  | `space` / `x` | check off or uncheck |
  | `⏎` / `e` | edit (a dialog) |
  | `a` / `A` | add a task / a subtask |
  | `⌫` / `d` | delete |
  | `n` | do next: moves it first and tells the agent at once |
  | `u` | undo |
  | `h` | hide or show finished tasks |
  | `s` | send queued edits now |
  | `c` | copy as Markdown (OSC 52) |
  | `C` | clear the list (asks first) |
  | `.` | jump to the current task |
  | `esc` / `q` | close the panel |

- **`/tasks sync|clear|hide-done|send|copy|close`** in the TUI. `sync` runs the tracker now.
- **`/task-pane sync|clear|show|hide-done|send`**: the same on the server, for clients without this TUI (desktop, `opencode run`, the API).
- **tmux**: `packages/tui/bin/task-pane watch` (or `open`, `status`, `list`) shows and edits any harness's list; OpenCode sessions are under `opencode`.

## Handing work to another agent

`/tasks take [agent]` and `/tasks give [agent]`: `take [agent]` takes over the newest unfinished list in this folder (that agent's, if named); `give [agent]` hands this list to the newest session of that agent here. Agents: `claude`, `codex`, `opencode`, `pi`, `antigravity` (`agy`). With no agent named, or `H` in the panel, a numbered picker shows this folder's lists (or agents, when this list has open work). The receiving agent gets one note with a short summary at its next step. See the main README for every agent's version.

## How it works

```
OpenCode server ──hooks/events──▶ src/server.ts ─▶ src/adapter.ts ──update()──▶ ~/.task-pane/sessions/opencode/<session>.json
   ▲                                   │ tracker: ctx.experimental.generate.text (cheap model)       ▲      │
   └── ctx.session.synthetic(steer) ◀──┘ poll 500 ms: pending edits → one note                       │      ▼
OpenCode TUI: src/tui.tsx (sidebar + panel) ── edits: update(edit(op)) ─────────────────────────────┘  task-pane watch (tmux)
```

- **What it watches**: the `prompt` session hook (your messages; a turn starts), `tool.hook("execute.after")` (each tool call with its input and result), and the event stream for `session.text.ended` (the agent's text), `session.execution.*` (turn start and end) and `session.renamed`. Subagent sessions (those with a `parentID`) are skipped. A session first seen mid-way (after a restart or a plugin reload) is caught up from `ctx.session.context`.
- **When the tracker runs**: core's `gate`: the first tool call of a turn, then every 4 tool calls and 30 s, and once when a turn that used tools ends (with the final reply). The answer is merged onto the list as it is when the answer lands (`mergeTracked`), so edits made during the call are kept.
- **Which model**: `model` if set; else small models (haiku, flash, mini, nano, lite…) with Claude Haiku, Gemini Flash, GPT mini and DeepSeek Flash first, the session's own provider first, then by price; then the session's model. Free gateway models are skipped: OpenCode's stateless generate refuses them. A try that fails or takes over 20 s moves on to the next model, and the one that answers is used first from then on. OpenCode reports no token counts for these calls; the session file's counts are estimates (4 characters a token).
- **Your edits to the agent**: the panel and the tmux pane write `pending` lines into the session file. The server part checks the file every 500 ms. A working agent gets them once they have settled for 1.5 s; "do next" and "send now" go at once; an idle agent gets them with your next message. Each batch is one `session.synthetic` message with `delivery: "steer"` (before the agent's next model call, even mid-turn) and `resume: false` (it never starts a turn by itself). It shows in the transcript as "◈ task-pane: N edits to the task list".
- **New marks**: OpenCode's server cannot tell whether you are looking, so what the tracker adds is marked new until you send your next message or focus the panel.
- **Logs**: `~/.task-pane/logs/opencode.log` (tracker model, each run, delivery failures).

## Develop

```sh
pnpm --filter @task-pane/opencode test       # node --test, a fake OpenCode context
pnpm --filter @task-pane/opencode typecheck
```

The OpenCode and OpenTUI types the code uses are declared locally (`src/host.ts`, `src/types/opentui-solid.d.ts`), copied from `@opencode/plugin` 2.5.1 and `@opentui/solid` 0.9, so nothing large is installed. The TUI view (`src/tui.tsx`) is thin; its logic is in `src/pane.ts` and tested there.

Live check used: a project with `.opencode/opencode.jsonc` listing this directory, `opencode serve` on a local port, `opencode run --server … -s <session>` for prompts, and the TUI in a detached tmux session (`opencode --server …`) read back with `tmux capture-pane`.
