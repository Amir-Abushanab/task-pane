# task-pane for Google Antigravity

Your agent's task list in a side pane. A cheap side model call (the *tracker*) infers the list from what the agent does, so the agent makes no tool calls for it and gets nothing extra in its context. You can reorder, nest, check off, edit, add and delete tasks; your edits reach the agent as **one short note** before its next model call.

It is an Antigravity **plugin**: lifecycle hooks keep the list, and a small MCP server shows it as an MCP App side pane. The list lives in the shared task-pane session file, so the terminal pane (`task-pane watch`) shows and edits the same list.

## Where you can see the pane

| Surface | Hooks (list kept, notes delivered) | Side pane |
|---|---|---|
| Antigravity App (v2.34+) | yes | yes: MCP App `aux_pane` tab |
| `agy` CLI | yes (checked live, agy 1.5.30) | no: use the tmux pane |
| Antigravity IDE | workspace/global hooks only (the docs list no plugin hooks for the IDE) | no: use the tmux pane |

The terminal pane works everywhere: `packages/tui/bin/task-pane watch -H antigravity` from your project folder, or `task-pane open -H antigravity` to split it into tmux or Rex.

## Install

Needs Node 23.6 or later (it runs the TypeScript directly) and this checkout to stay where it is: the plugin's commands point back at it.

```sh
cd ~/Code/task-pane && pnpm install
node adapters/antigravity/src/cli.ts build-plugin            # writes ~/.task-pane/antigravity/plugin/task-pane
agy plugin install ~/.task-pane/antigravity/plugin/task-pane # all workspaces, CLI and App
```

Or for one project only, build it into the workspace's plugin folder (no global change):

```sh
node adapters/antigravity/src/cli.ts build-plugin --out /path/to/project/.agents/plugins/task-pane
```

Check it with `agy plugin validate --strict <dir>`. Rebuild after moving the checkout or switching Node versions (the folder holds absolute paths to both, and to `agy`). If `TASK_PANE_HOME` is set when you build, it is baked in too.

## Use

- **Antigravity App:** Overview > Plugins > Task pane (or the side panel's **+** menu) opens the **Tasks** tab beside the conversation. It follows the most recently active conversation; a picker appears when there are several.
  - Check a box to mark a task done (its subtasks too). Double-click a task (or ✎) to reword it. Hover a row for ↑ ↓ → ← (move, nest, un-nest), ⏵ (do this next) and ✕. Drag the ⋮⋮ handle to reorder; drop it to the right of a row to nest it there. Alt+arrows on the handle move it from the keyboard.
  - The footer adds tasks (Enter at the end; Shift+Enter under the task you last clicked) and has Send now, Undo, Hide done, Copy (Markdown) and Clear.
  - "N edits queued" shows what the agent has not received yet.
- **CLI:** run `agy` as usual and keep `task-pane watch -H antigravity` open in a split.

## Handing work to another agent

Antigravity has no plugin commands, so it lives in the pane: `take [agent]` takes over the newest unfinished list in this folder (that agent's, if named); `give [agent]` hands this list to the newest session of that agent here. Agents: `claude`, `codex`, `opencode`, `pi`, `antigravity` (`agy`). Press `H` or **Give or take…**: on a list with open work it offers other agents in this folder; on an empty one, their unfinished lists. Pick one by number or click. The receiving agent gets one note with a short summary at its next step. See the main README for every agent's version.

## How it works

```
Antigravity ──hooks──▶ bin/task-pane-agy hook ──▶ ~/.task-pane/sessions/antigravity/<conversation>.json
                         │  (≈100 ms, fails open)        ▲              ▲
                         └─ spawns, detached ─▶ tracker ─┘              │ edits (pending lines)
App side pane ◀─MCP App─ bin/… mcp (stdio) ──────────────────────────────┤
tmux pane ───────────────────────────── task-pane watch ─────────────────┘
```

- **SessionStart** records the conversation's folder.
- **PreInvocation** (before every model call) records the user's prompt at the start of a turn, and if you edited the list, takes your queued edits (`takeNote`) and returns them once as an `injectSteps` system message. The note stays in the conversation history, like any injected step.
- **PostToolUse** appends the tool call to the event log and runs the shared gate: the first tool call of a turn, then every 4 calls and 30 s. When a run is due and none is running (`tracker.runningSince`, taken over after 3 min), it starts a detached tracker.
- **Stop** records the final reply and runs the gate's turn end (one more tracker run if the turn used tools).
- **The tracker** builds a digest from Antigravity's own transcript (`transcriptPath`, which also has the agent's words between tool calls), or from the hook event log when that cannot be read, asks the model, and merges the answer into the list *as it is when the answer arrives*, so edits you make meanwhile are kept.
- Subagents' tool calls count toward their root conversation's list; notes go to the root agent only.
- **The MCP server** serves the view (`ui://task-pane/pane.html`) and three tools: `task_pane` (opens the pane; the only one the agent can see), and the app-only `task_pane_state` and `task_pane_edit`. Every edit goes through core's `edit()` under the session file's lock. The view polls every 1.5 s, one call at a time.

### The tracker model

| Setting | Model |
|---|---|
| default | your own Antigravity login: `agy -p --output-format json --model gemini-4-hydrogen-low --effort low` |
| `TASK_PANE_ASK=anthropic` | Claude Haiku via `anthropicAsk()` (`ANTHROPIC_API_KEY` or `ant auth login`) |
| `TASK_PANE_ASK_CMD="…"` | any command: prompt on stdin, answer on stdout |

The `agy` run sets `TASK_PANE_TRACKER=1`, so this plugin's hooks ignore it (no recursion). It runs in an empty folder (`~/.task-pane/antigravity/tracker-workspace`) so no project rules or workspace plugins load. Afterwards its conversation is deleted (`agy conversations clean --yes <id>` and its `brain/` folder) so it does not clutter your list or `agy -c`. Set `TASK_PANE_AGY_KEEP=1` to keep it for debugging.

Other knobs: `TASK_PANE_AGY_MODEL`, `TASK_PANE_AGY_EFFORT`, `TASK_PANE_AGY_BIN`, `TASK_PANE_AGY_NOTE_AS=user` (deliver notes as a user message instead of a system message), `TASK_PANE_HOME`. Tracker errors show in the pane's status line and in `~/.task-pane/antigravity/tracker.log`.

## Develop

```sh
pnpm --filter @task-pane/antigravity test       # hooks with fake payloads, fake ask, MCP handlers, stdio, plugin folder
pnpm --filter @task-pane/antigravity typecheck
```

`src/hook.ts` (hooks), `src/track.ts` (tracker process), `src/ask.ts` (agy/anthropic/command ask), `src/transcript.ts` (Antigravity transcript reader), `src/mcp.ts` + `src/view.html` (MCP App), `src/plugin.ts` (plugin folder), `src/cli.ts` (entry).

## What has been checked, and what has not

- **Live, `agy` 1.5.30:** the plugin loads from a workspace's `.agents/plugins/` and passes `agy plugin validate --strict`; SessionStart, PreInvocation and Stop fire on an `agy -p` prompt and fill the session file; a queued edit was delivered on the next prompt and shows in the transcript as `SYSTEM_MESSAGE` "injected by a PreInvocation hook". The default tracker ran `agy -p`, recorded its error in the session, and deleted its own conversation.
- **Not live:** the account's weekly model quota was used up, so no model call has succeeded through `agy`: PostToolUse never fired live (no tool calls), and no tracker answer has come back through `agy` (the tracker is tested with fake and command asks). The MCP server was driven over real stdio, and the view was rendered and clicked in headless Chrome under a fake MCP Apps host. The Antigravity App's aux pane itself cannot be tested headlessly and has not been opened.
