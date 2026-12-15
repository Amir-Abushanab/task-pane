# task-pane

A side pane that keeps the agent's task list while it works. You can reorder, nest, check off, edit and add tasks, and the agent follows your edits.

The agent never calls a tool for this. A side tracker reads the conversation and keeps the list up to date. By default the tracker is Haiku, and it adds about 0.5% to a session's cost. Your edits reach the agent as one short note at its next step.

## Using it

- `/taskpane` shows or hides the pane (`/taskpane show` and `/taskpane hide` do one or the other). It also opens by itself when the first tasks appear. You can also close it with the ✕ on its border.
- **Getting in:** `ctrl+x t` from the prompt, or click the pane. Esc goes back. While the pane has the keyboard, its header shows a lit **TASKS** badge and the key list; otherwise it shows a dim `tasks` and the way in.
- **Terminal keys:** ↑↓ move, **g/G** first/last task (Home/End too), ⌥↑↓ reorder, ⌥←→ nest (Shift works in place of ⌥, and so do Tab and Shift+Tab), ←→ fold, space checks off, Return edits, a/A add a task or subtask, ⌫ deletes, **n** does this next (moves it first and tells the agent at once), **.** jumps to the current task, **h** hides or shows finished tasks, **c** copies the list as Markdown, **s** sends queued edits now, **u** undoes, **C** twice clears the list. On Windows and Linux, ⌥ is Alt, and the help row says so. You can also drag with the mouse.
- **Handing work to another agent:** `/taskpane take [agent]` takes over the newest unfinished list in this folder (that agent's, if named); `/taskpane give [agent]` hands this list to the newest session of that agent here. Agents: `claude`, `codex`, `opencode`, `pi`, `antigravity` (`agy`). With no agent, or `H` in the pane, a picker lists this folder's lists (or agents, when this list has open work); press a number. The receiving agent gets one note with a short summary at its next step.
- **Changing keys:** `/taskpane keys` lists every action and its keys. `/taskpane keys <action> <key>[,<key>]` rebinds one, e.g. `/taskpane keys next N` or `/taskpane keys reorder-up ctrl+up,K`. A key you give to one action leaves any other that had it. `/taskpane keys <action> default` puts one back, and `/taskpane keys reset` puts them all back. Keys are kept across sessions. Spell keys as `alt+up`, `⌥↑`, `shift+tab`, `enter`, `N`; the prompt shortcut is `open` and takes a chord like `ctrl+x t`.
- **Desktop app:** drag and drop. Drag right to nest.
- **VS Code and mobile:** buttons and an add field.
- Tasks the tracker adds while you're away show in **bold** with a `new` tag. The list scrolls to show them.

## Commands

| Command | What it does |
|---|---|
| `/taskpane mode haiku\|mix\|main` | Which model tracks: Haiku (default), Haiku plus one check by your session's model at the end of each turn, or your session's model for every check |
| `/taskpane sync` | Update the list now |
| `/taskpane pause` / `resume` | Stop or restart tracking |
| `/taskpane clear` | Empty the list |
| `/taskpane cost [on\|off]` | Show the tracker's estimated cost (off by default) |
| `/taskpane cache [on\|off]` | Show context, prompt cache and window focus (off by default) |
| `/taskpane compare [off\|report]` | Blind side-by-side comparison of the tracker modes |
| `/taskpane vote A\|B\|C` | Pick the best list in a comparison |

## Settings

- `TASK_PANE_MODEL` picks the tracker's small model. The default is the `haiku` alias, which follows the newest Haiku your Claude Code knows.
- The list is also written to `~/.claude/task-pane/<session-id>.json` for other tools to read.
