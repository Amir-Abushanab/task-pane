# task-pane for Google Antigravity

Shows your agent's task list in a side pane. A separate model call (the tracker) infers the list from what the agent does, so the agent makes no tool calls for it and nothing extra is added to its context. You can reorder, nest, check off, edit, add and delete tasks. Your edits reach the agent as one short note before its next model call.

The adapter is an Antigravity plugin. Lifecycle hooks maintain the list, and a small MCP server displays it as an MCP App side pane. The list is stored in the shared task-pane session file, so the terminal pane (`task-pane watch`) shows and edits the same list.

## Where the pane is available

| Surface | Hooks (list kept, notes delivered) | Side pane |
|---|---|---|
| Antigravity App (v2.34+) | yes | yes: MCP App `aux_pane` tab |
| `agy` CLI | yes (checked live, agy 1.5.30) | no: use the tmux pane |
| Antigravity IDE | workspace/global hooks only (the docs list no plugin hooks for the IDE) | no: use the tmux pane |

The terminal pane works everywhere. Run `packages/tui/bin/task-pane watch -H antigravity` from your project folder, or `task-pane open -H antigravity` to open it in a tmux or Rex split.

## Install

From npm: `npm i -g task-pane && task-pane install antigravity`. The steps below are for running from a clone.

Requires Node 23.6 or later, because the plugin runs the TypeScript directly. The checkout must stay where it is, because the plugin's commands point back to it.

```sh
cd ~/Code/task-pane && pnpm install
node adapters/antigravity/src/cli.ts build-plugin            # writes ~/.task-pane/antigravity/plugin/task-pane
agy plugin install ~/.task-pane/antigravity/plugin/task-pane # all workspaces, CLI and App
```

To install it for a single project without any global change, build it into the workspace's plugin folder:

```sh
node adapters/antigravity/src/cli.ts build-plugin --out /path/to/project/.agents/plugins/task-pane
```

Check the result with `agy plugin validate --strict <dir>`. Rebuild after moving the checkout or switching Node versions, since the plugin folder holds absolute paths to both, and to `agy`. If `TASK_PANE_HOME` is set when you build, its value is baked in too.

## Usage

### Antigravity App

Open Overview > Plugins > Task pane, or use the side panel's **+** menu, to show the **Tasks** tab next to the conversation. It follows the most recently active conversation. If there are several, a picker appears.

- Check a box to mark a task done, along with its subtasks.
- Double-click a task, or click ✎, to reword it.
- Hover over a row for ↑ ↓ → ← (move, nest, un-nest), ⏵ (do this next) and ✕.
- Drag the ⋮⋮ handle to reorder. Drop it to the right of a row to nest it under that row. Alt+arrow keys on the handle move it from the keyboard.
- The footer has a field for adding tasks. Enter adds at the end, and Shift+Enter adds under the task you last clicked. It also has Send now, Undo, Hide done, Copy (Markdown) and Clear.
- "N edits queued" shows edits the agent hasn't received yet.

### CLI

Run `agy` as usual and keep `task-pane watch -H antigravity` open in a split.

## Handing work to another agent

Antigravity has no plugin commands, so handoff is done from the pane. `take [agent]` takes over the newest unfinished list in this folder, or that agent's newest list if you name one. `give [agent]` hands this list to the newest session of that agent in this folder. Agents are `claude`, `codex`, `opencode`, `pi` and `antigravity` (`agy`).

Press `H` or click **Give or take…**. On a list with open work, it offers the other agents in this folder. On an empty list, it offers their unfinished lists. Choose one by number or by clicking. The receiving agent gets one note with a short summary on its next step. See the main README for how this works with each agent.

## How it works

```
Antigravity ──hooks──▶ bin/task-pane-agy hook ──▶ ~/.task-pane/sessions/antigravity/<conversation>.json
                         │  (≈100 ms, fails open)        ▲              ▲
                         └─ spawns, detached ─▶ tracker ─┘              │ edits (pending lines)
App side pane ◀─MCP App─ bin/… mcp (stdio) ──────────────────────────────┤
tmux pane ───────────────────────────── task-pane watch ─────────────────┘
```

- `SessionStart` records the conversation's folder.
- `PreInvocation` runs before every model call. At the start of a turn it records the user's prompt. If you have edited the list, it takes your queued edits (`takeNote`) and returns them once as an `injectSteps` system message. The note stays in the conversation history like any other injected step.
- `PostToolUse` appends the tool call to the event log and runs the shared gate. The gate fires on the first tool call of a turn, then every 4 calls and 30 s. When a run is due and none is in progress (`tracker.runningSince`, taken over after 3 min), the hook starts a detached tracker.
- `Stop` records the final reply and runs the gate's turn-end step, which triggers one more tracker run if the turn used tools.

The tracker builds a digest from Antigravity's own transcript (`transcriptPath`), which also includes the agent's text between tool calls. If the transcript can't be read, it falls back to the hook event log. It then asks the model and merges the answer into the list as it is when the answer arrives, so edits you make in the meantime are kept.

Tool calls from subagents count toward their root conversation's list. Notes go only to the root agent.

The MCP server serves the view (`ui://task-pane/pane.html`) and three tools. `task_pane` opens the pane and is the only tool the agent can see. `task_pane_state` and `task_pane_edit` are app-only. Every edit goes through core's `edit()` under the session file's lock. The view polls every 1.5 s, one call at a time.

### The tracker model

| Setting | Model |
|---|---|
| default | your own Antigravity login: `agy -p --output-format json --model gemini-4-hydrogen-low --effort low` |
| `TASK_PANE_ASK=anthropic` | Claude Haiku via `anthropicAsk()` (`ANTHROPIC_API_KEY` or `ant auth login`) |
| `TASK_PANE_ASK_CMD="…"` | any command: prompt on stdin, answer on stdout |

The `agy` run sets `TASK_PANE_TRACKER=1`, so this plugin's hooks ignore it and don't recurse. It runs in an empty folder (`~/.task-pane/antigravity/tracker-workspace`), so no project rules or workspace plugins load. Afterwards its conversation is deleted (`agy conversations clean --yes <id>` and its `brain/` folder), so it doesn't clutter your conversation list or `agy -c`. Set `TASK_PANE_AGY_KEEP=1` to keep it for debugging.

Other settings are `TASK_PANE_AGY_MODEL`, `TASK_PANE_AGY_EFFORT`, `TASK_PANE_AGY_BIN`, `TASK_PANE_AGY_NOTE_AS=user` (deliver notes as a user message instead of a system message) and `TASK_PANE_HOME`. Tracker errors appear in the pane's status line and in `~/.task-pane/antigravity/tracker.log`.

## Development

```sh
pnpm --filter @task-pane/antigravity test       # hooks with fake payloads, fake ask, MCP handlers, stdio, plugin folder
pnpm --filter @task-pane/antigravity typecheck
```

- `src/hook.ts`: hooks
- `src/track.ts`: tracker process
- `src/ask.ts`: agy, anthropic and command ask
- `src/transcript.ts`: Antigravity transcript reader
- `src/mcp.ts` and `src/view.html`: MCP App
- `src/plugin.ts`: plugin folder
- `src/cli.ts`: entry point

## Testing status

Tested live with `agy` 1.5.30:

- The plugin loads from a workspace's `.agents/plugins/` and passes `agy plugin validate --strict`.
- SessionStart, PreInvocation and Stop fire on an `agy -p` prompt and fill the session file.
- A queued edit was delivered on the next prompt. It shows in the transcript as `SYSTEM_MESSAGE` "injected by a PreInvocation hook".
- The default tracker ran `agy -p`, recorded its error in the session, and deleted its own conversation.

Not tested live:

- No model call has succeeded through `agy`, because the test account's weekly model quota ran out. As a result, PostToolUse has never fired live (there were no tool calls), and no tracker answer has come back through `agy`. The tracker is tested with fake and command asks.
- The MCP server was driven over real stdio, and the view was rendered and clicked in headless Chrome under a fake MCP Apps host. The Antigravity App's aux pane can't be tested headlessly and has not been opened.
