# task-pane: the full guide

The coding agent's task list in a pane beside it. A cheap side model reads the conversation and keeps the list, so the agent makes no tool calls for it and its context stays clean. You reorder, nest, check off, edit, add and delete tasks; your edits reach the agent as one short note at its next step.

| Harness | Where the list shows | How your edits reach the agent | Folder |
|---|---|---|---|
| Claude Code | Its own pane (terminal, desktop app) | A note appended at the next step | `adapters/claude-code` |
| OpenCode | Sidebar and a session panel | Queued synthetic message | `adapters/opencode` |
| pi | Overlay on the right | `steer` message | `adapters/pi` |
| Codex CLI | The terminal pane, plus a status line | Hook context at the next tool call | `adapters/codex` |
| Antigravity | App side panel; terminal pane elsewhere | `injectSteps` before the next step | `adapters/antigravity` |

Every adapter writes the same file per session, `~/.task-pane/sessions/<harness>/<session>.json`, so the terminal pane works with all of them.

## The terminal pane

```sh
packages/tui/bin/task-pane open      # split beside this pane (tmux or Rex)
packages/tui/bin/task-pane           # or run it in a split of your own
packages/tui/bin/task-pane status    # one line for a tmux status bar
```

It follows the newest agent session for the current folder. To have `task-pane` on your PATH: `ln -s ~/Code/task-pane/packages/tui/bin/task-pane ~/.local/bin/`.

| Key | Action |
|---|---|
| ↑ ↓ (j k) | Move |
| ⌥↑ ⌥↓ (⇧↑ ⇧↓, K J) | Reorder |
| Tab / ⇧Tab (⌥→ ⌥←) | Nest / lift |
| ← → | Fold / unfold |
| space | Check off |
| ⏎ | Edit |
| a / A | Add a task / a subtask |
| ⌫ | Delete |
| n | Do this next (tells the agent at once) |
| . | Jump to the task in progress |
| g / G | First / last |
| h | Hide finished tasks |
| c | Copy as Markdown |
| s | Send queued edits now |
| u | Undo |
| C C | Clear the list |
| ? | All keys |
| q | Quit |

The mouse works too: click to select, click a task's mark to check it off, drag to reorder, scroll to move.

## Handing work between agents

Lists move between agents in the same folder, whichever harness they run in. Nothing moves unless you ask, since agents often run side by side in one folder on unrelated work.

Every agent uses the same two words, `take [agent]` and `give [agent]`. Agent names are `claude`, `codex`, `opencode`, `pi` and `antigravity` (or `agy`). In every pane, `H` opens a picker: a list with open work is given away, an empty one takes a list over.

| Where | Take a list | Give this list |
| --- | --- | --- |
| Claude Code | `/taskpane take [agent]`, or `H` in the pane | `/taskpane give [agent]`, or `H` |
| OpenCode | `/tasks take [agent]`, or `H` in the panel | `/tasks give [agent]`, or `H` |
| pi | `/tasks take [agent]`, or `H` in the overlay | `/tasks give [agent]`, or `H` |
| Codex | `!task-pane take [agent]` | `!task-pane give [agent]` |
| Antigravity | `H` or "Give or take…" in the pane | the same |
| Any terminal | `task-pane take [agent]`, or `H` in `task-pane watch` | `task-pane give <agent>`, or `H` |

With no agent named, the commands in Claude Code, OpenCode and pi open the picker. Codex sets `CODEX_THREAD_ID` for `!` commands, so `task-pane` knows which Codex session it was typed in. Anywhere else it uses the folder's newest session; `-H <agent>` or `-s <id>` picks another. `task-pane` is linked from `~/.local/bin`.

The receiving agent gets one note at its next step, or with your next message if it's idle (it is never woken). The note says which agent the work came from, gives a short "where it stands" summary from the tracker's model, and lists what's done and what's left, in order. The old list stays where it was, marked as handed on, so it is never taken twice. Tasks the receiving list already has are not added again. Only the list and the summary move; the conversation itself does not.

Optional: with `TASK_PANE_CARRY_HOURS=6`, a new session takes over the folder's latest unfinished list from the last 6 hours by itself.

## Layout

- `packages/core`: the list model, edits, tracker prompt and merge, the session file. Harness-neutral (`index.ts`) plus Node helpers (`node.ts`).
- `packages/tui`: the terminal pane.
- `adapters/*`: one per harness. The Claude Code mod carries a copy of `core/src/tasks.ts` (`pnpm sync:claude-code` refreshes it), because an installed mod can't import from outside its folder.

Requires Node ≥ 23.6 (TypeScript runs directly; no build step yet). `pnpm test` runs every package's tests.

`../DECISIONS.md` lists the calls made without you.
