# task-pane guide

task-pane shows a coding agent's task list in a pane beside it. A small, cheap model (the tracker) reads the conversation and keeps the list up to date, so the agent makes no tool calls for it and nothing is added to its context. You can reorder, nest, check off, edit, add and delete tasks. The agent gets a short summary of your changes before its next step.

| Agent | Where the list appears | How your edits reach the agent | Folder |
|---|---|---|---|
| Claude Code | Its own pane (terminal and desktop app) | A note added before its next step | `adapters/claude-code` |
| OpenCode | Sidebar and a session panel | A queued synthetic message | `adapters/opencode` |
| pi | An overlay on the right | A `steer` message | `adapters/pi` |
| Codex CLI | The terminal pane, plus the status line | Hook context at the next tool call | `adapters/codex` |
| Antigravity | A side panel in the app, the terminal pane elsewhere | `injectSteps` before the next step | `adapters/antigravity` |

Every adapter stores each session in the same format, at `~/.task-pane/sessions/<agent>/<session>.json`, so the terminal pane works with all of them.

## Terminal pane

```sh
packages/tui/bin/task-pane open      # open in a split next to this one (tmux or Rex)
packages/tui/bin/task-pane           # or run it in a split you made yourself
packages/tui/bin/task-pane status    # a one-line summary for a tmux status bar
```

It shows the most recent agent session in the current folder. To put `task-pane` on your PATH, run `ln -s /path/to/task-pane/packages/tui/bin/task-pane ~/.local/bin/`.

| Key | Action |
|---|---|
| ↑ ↓ (j k) | Move |
| ⌥↑ ⌥↓ (⇧↑ ⇧↓, K J) | Reorder |
| Tab / ⇧Tab (⌥→ ⌥←) | Indent / outdent |
| ← → | Collapse / expand |
| space | Check off |
| ⏎ | Edit |
| a / A | Add a task / a subtask |
| ⌫ | Delete |
| n | Do this next (tells the agent right away) |
| . | Go to the task in progress |
| g / G | First / last |
| h | Hide finished tasks |
| c | Copy as Markdown |
| s | Send queued edits now |
| u | Undo |
| C C | Clear the list |
| ? | Show all keys |
| q | Quit |

You can also use the mouse: click to select, click a checkbox to check it off, drag to reorder, and scroll.

## Moving a list to another agent

A list can move between agents working in the same folder, whichever tool they run in. This only happens when you ask for it, because you might have several agents in one folder working on unrelated things.

Every agent supports the same two commands, `take [agent]` and `give [agent]`. Agent names are `claude`, `codex`, `opencode`, `pi` and `antigravity` (or `agy`). Pressing `H` in any pane opens a picker: from a list with open tasks you choose where to give it, and from an empty list you choose one to take over.

| Where | Take a list | Give this list away |
| --- | --- | --- |
| Claude Code | `/taskpane take [agent]`, or `H` in the pane | `/taskpane give [agent]`, or `H` |
| OpenCode | `/tasks take [agent]`, or `H` in the panel | `/tasks give [agent]`, or `H` |
| pi | `/tasks take [agent]`, or `H` in the overlay | `/tasks give [agent]`, or `H` |
| Codex | `!task-pane take [agent]` | `!task-pane give [agent]` |
| Antigravity | `H`, or "Give or take…" in the pane | Same |
| Any terminal | `task-pane take [agent]`, or `H` in `task-pane watch` | `task-pane give <agent>`, or `H` |

In Claude Code, OpenCode and pi, leaving out the agent name opens the picker. In Codex, `task-pane` finds the right session through the `CODEX_THREAD_ID` variable that Codex sets for `!` commands. Everywhere else it uses the most recent session in the folder; pass `-H <agent>` or `-s <id>` to choose a different one.

The receiving agent gets a note before its next step. If it's idle, the note goes out with your next message; task-pane never starts a turn by itself. The note says which agent the work came from, summarizes the progress so far, and lists the finished and remaining tasks in order. The original list is marked as handed over so it can't be taken twice, and tasks the new list already has aren't duplicated. Only the list and the summary move, not the conversation.

To have new sessions pick up unfinished work automatically, set `TASK_PANE_CARRY_HOURS`. With `TASK_PANE_CARRY_HOURS=6`, a new session takes over the folder's most recent unfinished list if it changed in the last 6 hours.

## Repo layout

- `packages/core`: the list model, edits, the tracker prompt and merge logic, and the session files. `index.ts` works anywhere; `node.ts` adds Node-only helpers.
- `packages/tui`: the terminal pane.
- `adapters/*`: one adapter per agent. The Claude Code plugin keeps a copy of `core/src/tasks.ts`, because an installed plugin can't import files outside its own folder. Run `pnpm sync:claude-code` after changing the original.

TypeScript runs directly on Node 23.6+, so there's no build step. `pnpm check` runs the linters, type checks and tests. The reasoning behind the main design choices is in [DECISIONS.md](../DECISIONS.md).

## Releasing

The version lives in the root `package.json`. `pnpm version:bump patch` (or `minor`, `major`, or an exact version) updates it everywhere it appears, including the Claude Code plugin manifest, and `pnpm lint` fails if any copy disagrees. Push the bump to `main`: once CI passes, it tags the commit and publishes a GitHub Release listing the commits since the previous one. Claude Code users then get the new version with `/plugin update`; everyone else updates with `git pull`.
