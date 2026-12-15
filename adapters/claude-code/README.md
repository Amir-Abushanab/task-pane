# task-pane

Shows the agent's task list in a side pane while it works. You can reorder, nest, check off, edit and add tasks, and the agent follows your edits.

The agent doesn't call any tool to maintain the list. A separate tracker model reads the conversation and keeps the list up to date. The default tracker is Haiku, which adds about 0.5% to a session's cost. The agent receives your edits as one short note on its next step.

## Usage

`/taskpane` shows or hides the pane, and `/taskpane show` and `/taskpane hide` do one or the other. The pane also opens automatically when the first tasks appear. You can close it with the ✕ on its border.

To focus the pane, press `ctrl+x t` at the prompt or click it. Esc returns to the prompt. While the pane has focus, its header shows a highlighted **TASKS** badge and the key list. Otherwise it shows a dim `tasks` and the key to focus it.

### Keys

| Key | Action |
|---|---|
| ↑ ↓ | move |
| g / G (or Home / End) | first / last task |
| ⌥↑ ⌥↓ | reorder |
| ⌥← ⌥→ | nest (Shift works in place of ⌥, and so do Tab and Shift+Tab) |
| ← → | fold |
| space | check off |
| Return | edit |
| a / A | add a task / subtask |
| ⌫ | delete |
| n | do this next (moves it to the top and tells the agent immediately) |
| . | jump to the current task |
| h | hide or show finished tasks |
| c | copy the list as Markdown |
| s | send queued edits now |
| u | undo |
| C, twice | clear the list |

On Windows and Linux, ⌥ is Alt, and the help row shows it that way. You can also drag tasks with the mouse.

In the desktop app, use drag and drop, and drag right to nest. In VS Code and on mobile, use the buttons and the add field.

Tasks the tracker adds while you're away are shown in **bold** with a `new` tag, and the list scrolls to show them.

### Changing keys

`/taskpane keys` lists every action and its keys. `/taskpane keys <action> <key>[,<key>]` rebinds one, for example `/taskpane keys next N` or `/taskpane keys reorder-up ctrl+up,K`. Assigning a key to one action removes it from any other action that had it. `/taskpane keys <action> default` restores one action, and `/taskpane keys reset` restores them all. Bindings persist across sessions.

Write keys as `alt+up`, `⌥↑`, `shift+tab`, `enter` or `N`. The prompt shortcut is the action `open`, and it takes a chord like `ctrl+x t`.

### Handing work to another agent

`/taskpane take [agent]` takes over the newest unfinished list in this folder, or that agent's newest list if you name one. `/taskpane give [agent]` hands this list to the newest session of that agent in this folder. Agents are `claude`, `codex`, `opencode`, `pi` and `antigravity` (`agy`).

If you don't name an agent, or press `H` in the pane, a picker shows this folder's lists. If the current list has open work, it shows agents instead. Press a number to choose. The receiving agent gets one note with a short summary on its next step.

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

- `TASK_PANE_MODEL` sets the tracker's model. The default is the `haiku` alias, which resolves to the newest Haiku your Claude Code version knows about.
- The list is also written to `~/.claude/task-pane/<session-id>.json` so other tools can read it.
