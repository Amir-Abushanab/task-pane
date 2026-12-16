# task-pane for OpenCode

Shows the agent's task list next to an OpenCode v2 session. The list appears in the sidebar, in a session panel you can edit with the keyboard, and in the shared tmux pane (`task-pane watch`). A separate model call (the tracker) infers the list from a digest of the conversation, so the agent makes no tool calls for it and nothing is added to its context. Your edits (reorder, nest, check off, reword, add, delete, "do next") reach the agent as one short note on its next step.

Built and tested against OpenCode 2.5.1 (plugin API v2). V1 plugin hosts are not supported.

## Install

From npm: add `"task-pane"` to `plugins` in `opencode.jsonc`. The steps below are for running from a clone.

The plugin is this directory. Add it to `plugins` in your global `~/.config/opencode/opencode.jsonc` or in a project's `.opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["/path/to/task-pane/adapters/opencode"]
}
```

This one entry loads both the server part (`.` → `src/server.ts`) and the TUI part (`./tui` → `src/tui.tsx`). Run `pnpm install` once at the repo root so `@task-pane/core` resolves. OpenCode provides Solid and OpenTUI and compiles the `.tsx` itself, so there is nothing else to install.

To set options, use the object form. All options are optional.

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

`TASK_PANE_OPENCODE_MODEL` and `TASK_PANE_OPENCODE_COMMAND` set `model` and `command` from the environment. `TASK_PANE_HOME` changes where session files are stored (default `~/.task-pane`).

## Usage

### Sidebar

The sidebar shows progress (`3/7 ▰▰▰▱▱▱▱▱`) followed by the tasks:

| Mark | Meaning |
|---|---|
| `✔` | done |
| `▶` | in progress (shown in bold) |
| `○` | open |
| `▾` / `▸` | a task with subtasks, with its count |
| bold with `new` | added by the tracker since you last looked |
| `•` | added by you |

Queued edits, tracker errors and "tracking…" appear below the list.

### Panel

Open the panel with `/tasks`, `ctrl+x k` (`<leader>k`), or "Tasks: open the task panel" in the command palette. It uses the tmux pane's default keys:

| key | does |
|---|---|
| `↑↓` / `j k`, `g G` | move, first/last |
| `⌥↑↓` / `⇧↑↓` / `K J` | reorder |
| `tab` / `⇧tab` (`⌥→ ⌥←`) | nest under the task above / lift out |
| `←` `→` | fold (or go to the parent) / unfold |
| `space` / `x` | check off or uncheck |
| `⏎` / `e` | edit (in a dialog) |
| `a` / `A` | add a task / a subtask |
| `⌫` / `d` | delete |
| `n` | do next: moves it to the top and tells the agent immediately |
| `u` | undo |
| `h` | hide or show finished tasks |
| `s` | send queued edits now |
| `c` | copy as Markdown (OSC 52) |
| `C` | clear the list (asks first) |
| `.` | jump to the current task |
| `esc` / `q` | close the panel |

### Commands

- `/tasks sync|clear|hide-done|send|copy|close` work in the TUI. `sync` runs the tracker now.
- `/task-pane sync|clear|show|hide-done|send` do the same on the server, for clients without this TUI (desktop, `opencode run`, the API).

### tmux

`packages/tui/bin/task-pane watch` (or `open`, `status`, `list`) shows and edits the list for any harness. OpenCode sessions are listed under `opencode`.

## Handing work to another agent

Use `/tasks take [agent]` and `/tasks give [agent]`. `take` takes over the newest unfinished list in this folder, or that agent's newest list if you name one. `give` hands this list to the newest session of that agent in this folder. Agents are `claude`, `codex`, `opencode`, `pi` and `antigravity` (`agy`).

If you don't name an agent, or press `H` in the panel, a numbered picker shows this folder's lists. If the current list has open work, it shows agents instead. The receiving agent gets one note with a short summary on its next step. See the main README for how this works with each agent.

## How it works

```
OpenCode server ──hooks/events──▶ src/server.ts ─▶ src/adapter.ts ──update()──▶ ~/.task-pane/sessions/opencode/<session>.json
   ▲                                   │ tracker: ctx.experimental.generate.text (cheap model)       ▲      │
   └── ctx.session.synthetic(steer) ◀──┘ poll 500 ms: pending edits → one note                       │      ▼
OpenCode TUI: src/tui.tsx (sidebar + panel) ── edits: update(edit(op)) ─────────────────────────────┘  task-pane watch (tmux)
```

### Events

The plugin listens to:

- the `prompt` session hook (your messages, each of which starts a turn)
- `tool.hook("execute.after")` (each tool call with its input and result)
- the event stream for `session.text.ended` (the agent's text), `session.execution.*` (turn start and end) and `session.renamed`

Subagent sessions (those with a `parentID`) are skipped. If a session is first seen partway through, for example after a restart or a plugin reload, it is caught up from `ctx.session.context`.

### When the tracker runs

The schedule is core's `gate`. The tracker runs on the first tool call of a turn, then every 4 tool calls and 30 s, and once when a turn that used tools ends (including the final reply). The answer is merged onto the list as it is when the answer arrives (`mergeTracked`), so edits you make during the call are kept.

### Which model

The tracker uses `model` if you set it. Otherwise it tries small models (haiku, flash, mini, nano, lite…), ranked with Claude Haiku, Gemini Flash, GPT mini and DeepSeek Flash first, the session's own provider first, and then by price. The session's model is the last fallback. Free gateway models are skipped because OpenCode's stateless generate refuses them.

If a try fails or takes longer than 20 s, the tracker moves on to the next model. Whichever model answers is tried first from then on. OpenCode reports no token counts for these calls, so the counts in the session file are estimates (4 characters per token).

### Delivering your edits

The panel and the tmux pane write `pending` lines into the session file, and the server part checks the file every 500 ms. A working agent receives edits once they have been unchanged for 1.5 s. "Do next" and "send now" are sent immediately. An idle agent receives them with your next message.

Each batch is sent as one `session.synthetic` message with `delivery: "steer"` and `resume: false`. Steer delivery puts it before the agent's next model call, even mid-turn, and `resume: false` means it never starts a turn by itself. It appears in the transcript as "◈ task-pane: N edits to the task list".

### New tasks

OpenCode's server can't tell whether you're looking at the session. Tasks the tracker adds stay marked new until you send your next message or focus the panel.

### Logs

`~/.task-pane/logs/opencode.log` records the tracker model, each run, and delivery failures.

## Development

```sh
pnpm --filter @task-pane/opencode test       # node --test, a fake OpenCode context
pnpm --filter @task-pane/opencode typecheck
```

The OpenCode and OpenTUI types the code uses are declared locally (`src/host.ts`, `src/types/opentui-solid.d.ts`), copied from `@opencode/plugin` 2.5.1 and `@opentui/solid` 0.9, to avoid installing large packages. The TUI view (`src/tui.tsx`) is thin. Its logic lives in `src/pane.ts` and is tested there.

The live test setup was a project with `.opencode/opencode.jsonc` listing this directory, `opencode serve` on a local port, and `opencode run --server … -s <session>` to send prompts. The TUI ran in a detached tmux session (`opencode --server …`) and was read back with `tmux capture-pane`.
