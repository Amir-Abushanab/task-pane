# task-pane for pi

Shows the agent's task list in [pi](https://github.com/earendil-works/pi) and lets you edit it.

A separate model (the tracker) reads a digest of the conversation and keeps the list up to date. The agent makes no tool calls for it, and nothing is added to its context. You can reorder, nest, check off, reword, add and delete tasks. The agent receives all your edits as one short note on its next step.

The list is written to `~/.task-pane/sessions/pi/<session-id>.json`, the same file the tmux pane (`task-pane watch` in `packages/tui`) shows and edits. Edits made in the tmux pane reach the agent the same way.

## Install

From npm: `pi install npm:task-pane`. The steps below are for running from a clone.

pi loads the extension from this package's `src/index.ts` as TypeScript. It needs `@task-pane/core` from this workspace, so run `pnpm install` at the repo root first.

To try it once:

```sh
pi -e ~/Code/task-pane/adapters/pi
```

To keep it, add the folder to `~/.pi/agent/settings.json` (or a project's `.pi/settings.json`):

```json
{ "extensions": ["~/Code/task-pane/adapters/pi"] }
```

`/reload` picks up changes. The package is tagged `pi-package` but isn't on npm yet, because core is a workspace package and isn't built.

## Usage

| | |
|---|---|
| The overlay | Sits on the right side of the chat, about 30% wide. It appears once there's a list and doesn't take keyboard focus. |
| `alt+t` | Focuses the list for editing. Press it again, or `esc`, to return to the prompt. Set a different key with `TASK_PANE_PI_KEY`, for example `ctrl+shift+t`. On a Mac, `alt` requires "Use Option as Meta" in the terminal. `/tasks focus` always works. |
| Narrow terminal | Under 100 columns, a compact list (progress and the next few open tasks) appears above the editor instead. Focusing still opens the full overlay. |
| Footer | `☑ 2/5 · current task`, plus `⟳` while the tracker runs and `n✎` for edits not yet sent. |
| `/tasks` | Shows or hides the list. Subcommands: `/tasks show`, `hide`, `focus`, `sync` (run the tracker now), `clear` (asks first, and the agent is told), `status` (tracker model, runs, tokens, last error). |

Keys while the list has focus (the same bindings as the tmux pane, from core):

| Key | Action |
|---|---|
| `↑` `↓` / `j` `k`, `g` `G` | move; first, last |
| `⌥↑` `⌥↓` / `⇧↑` `⇧↓` / `K` `J` | reorder |
| `tab` / `⇧tab` | nest under the task above / lift out a level |
| `←` `→` | fold / unfold (`←` on a leaf jumps to its parent) |
| `space` / `x` | check off or uncheck |
| `enter` / `e` | edit the text (enter saves, esc cancels) |
| `a` / `A` | add a task / add a subtask |
| `⌫` / `d` | delete |
| `n` | do this next: moves it to the top and tells the agent immediately |
| `.` | jump to the task in progress |
| `u` | undo your last edit |
| `h` | hide or show finished tasks |
| `c` | copy the list as Markdown |
| `s` | send queued edits now (when pi is idle, this starts a turn) |
| `C` `C` | clear the list |
| `esc` | back to the prompt |

Tasks the tracker added since your last message stay **bold** until you send a message or focus the list.

## Handing work to another agent

Use `/tasks take [agent]` and `/tasks give [agent]`. `take` takes over the newest unfinished list in this folder, or that agent's newest list if you name one. `give` hands this list to the newest session of that agent in this folder. Agents are `claude`, `codex`, `opencode`, `pi` and `antigravity` (`agy`).

If you don't name an agent, or press `H` in the overlay, pi's selection list shows this folder's lists. If the current list has open work, it shows agents instead. The receiving agent gets one note with a short summary on its next step. See the main README for how this works with each agent.

## How it works

### What the tracker sees

Each finished pi message (`message_end`) is converted to a core `AgentEvent`. That covers your messages, the agent's messages, and each tool call with the beginning of its result. On `session_start` and `/tree`, the log is rebuilt from the current branch. The tracker receives `digestEvents()` of that log, the current list and, at the end of a turn, the agent's final reply.

### When it runs

The schedule is core's `gate()`, the same rule the Claude Code adapter uses. The tracker runs after the first tool call of a turn, then at most every 4 tool calls and 30 s, and once when a turn that used tools settles.

A turn starts at your prompt (`before_agent_start`) and ends at `agent_settled`. Only top-level tool calls are counted, at `tool_execution_end`. Runs that come due together are coalesced (250 ms). If a run comes due while another is in flight, it runs once more afterwards. The answer is merged onto the list as it is when the answer arrives (core `mergeTracked`), so edits made during the call are kept. `/tree` and quitting abort a run in flight.

### Which model

The tracker calls `ctx.modelRegistry.streamSimple()`, so it uses your existing pi login, with reasoning off and at most 2048 output tokens. By default it picks the newest cheap model from the provider you're using, in this order: haiku, flash, mini or nano, lite or small. It never picks a model that costs more than your current one. If none fits, it uses your current model.

To override the choice, set `TASK_PANE_PI_MODEL=provider/id` or pass `--task-pane-model provider/id`. The tracker's usage is added to pi's own totals (`pi.appendUsage`, kind `task-pane`), so the footer cost includes it.

### How your edits reach the agent

Edits from the overlay and the tmux pane are queued as `pending` lines in the session file, which the extension polls every second. At each step boundary (`turn_end`, `agent_before_settle`), it collects them into one note (`takeNote`) and adds it as a hidden `custom_message` (`customType: "tasklist-edit"`). The model sees it before its next call. Timing depends on what the agent is doing:

- If the agent is about to take another step, the note is sent immediately.
- Urgent edits ("do next", "send now") are sent at the next boundary. If the agent was about to stop, the extension asks pi for one more step so the agent can act on them.
- Other edits made while the agent is finishing, or while pi is idle, are sent with your next prompt (`before_agent_start`), still as one note.

### Branches and forks

The list is also mirrored into pi's session as a `custom` entry (`customType: "task-pane"`), which is never sent to the model. The mirror is updated at step boundaries while the agent runs, and shortly after changes while pi is idle. On `/tree`, the list switches to the one that branch last had, and edits queued for the other branch are dropped. A fork starts from its branch's list. A resumed session reads the session file, which always has the newest copy.

### The session file

The session file is created the first time there's something to write, which is your first prompt. It records `harness: "pi"`, pi's session id, `cwd` and a title (the session name or your first prompt). All writes go through core's `update()` under the file lock.

## Files

- `src/index.ts`: the extension. It connects pi events, the `alt+t` shortcut, `/tasks` and the `--task-pane-model` flag.
- `src/controller.ts`: one session's list, covering tracker runs, the session file, note delivery, snapshots and usage.
- `src/convert.ts`: converts pi messages and session entries to `AgentEvent`s, and builds the branch snapshot and the title.
- `src/model.ts`: tracker model selection, and the `Ask` over pi's registry.
- `src/pane.ts`: the overlay component, key handling and inline editing, the narrow widget, and the footer status.
- `src/view.ts`: pure rendering (box, rows, scrolling, help), tested without a terminal.
- `src/keys.ts`: maps terminal input to core key actions.
- `test/adapter.test.ts`: unit and integration tests against a mocked pi API.
- `test/live/faux.ts` and `scripts/live.sh`: a live run of real pi with a scripted provider.

## Development

```sh
pnpm --filter @task-pane/pi test        # node --test, no network
pnpm --filter @task-pane/pi typecheck
pnpm --filter @task-pane/pi live -- /tmp/tp-live "Write a greeting script and run it"
```

`scripts/live.sh` runs pi 1.10.0 from `node_modules`. It gives pi a throwaway `HOME`, `PI_CODING_AGENT_DIR`, session dir and `TASK_PANE_HOME` under the sandbox folder, and a scripted `faux` provider (`test/live/faux.ts`). The provider acts as both the agent and the tracker (`faux-mini`). As the agent, it runs two `bash` steps and then replies with how many task-list notes it saw. The script needs no credentials, costs nothing, and never touches `~/.pi` or `~/.task-pane`. To watch the same list from another tmux pane:

```sh
TASK_PANE_HOME=/tmp/tp-live/task-pane packages/tui/bin/task-pane watch --harness pi --cwd /tmp/tp-live/work
```

## Limitations

- The overlay draws over the right part of the chat and doesn't reflow it. Hide it with `/tasks`.
- The extension gets no focus or away signal from the terminal, so "new" means added since your last message, or since you last focused the list.
- In print, JSON and RPC modes, the tracker still runs and writes the session file. RPC also gets the footer status. Only the TUI shows the overlay.
- Tested against pi 1.10.0.
