# task-pane for pi

Shows the agent's task list in [pi](https://github.com/earendil-works/pi), and lets you edit it.

- **The list is inferred, not reported.** A cheap side model (the "tracker") reads a digest of the conversation and keeps the list up to date. The agent makes no tool calls for it, and nothing is added to its context.
- **You can edit it.** Reorder, nest, check off, reword, add and delete tasks. The agent gets all your edits as **one short note** at its next step.
- **The tmux pane sees the same list.** It's written to `~/.task-pane/sessions/pi/<session-id>.json`, the file `task-pane watch` (in `packages/tui`) shows and edits. Edits made in that pane reach the agent the same way.

## Install

The extension is this package's `src/index.ts`, loaded as TypeScript by pi. It needs `@task-pane/core` from this workspace, so run `pnpm install` at the repo root first.

To try it once:

```sh
pi -e ~/Code/task-pane/adapters/pi
```

To keep it, add the folder to `~/.pi/agent/settings.json` (or to a project's `.pi/settings.json`):

```json
{ "extensions": ["~/Code/task-pane/adapters/pi"] }
```

`/reload` picks up changes. The package is tagged `pi-package`, but it isn't on npm yet: core is a workspace package and isn't built.

## Use

| | |
|---|---|
| The overlay | On the right side of the chat, about 30% wide. It appears once there's a list, and it doesn't take the keyboard. |
| `alt+t` | Focus the list to edit it (press it again, or `esc`, to go back to the prompt). Set another key with `TASK_PANE_PI_KEY`, for example `ctrl+shift+t`. On a Mac, `alt` needs "Use Option as Meta" in the terminal; `/tasks focus` always works. |
| Narrow terminal | Under 100 columns, a compact list (progress and the next few open tasks) sits above the editor instead. Focusing still opens the full overlay. |
| Footer | `☑ 2/5 · current task`, plus `⟳` while the tracker runs and `n✎` for edits not yet sent. |
| `/tasks` | Show or hide the list. Subcommands: `/tasks show`, `hide`, `focus`, `sync` (run the tracker now), `clear` (asks first; the agent is told), `status` (tracker model, runs, tokens, last error). |

Keys while focused (the same bindings as the tmux pane, from core):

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
| `n` | do this next: it moves first, and the agent is told at once |
| `.` | jump to the task in progress |
| `u` | undo your last edit |
| `h` | hide or show finished tasks |
| `c` | copy the list as Markdown |
| `s` | send queued edits now (when pi is idle, this starts a turn) |
| `C` `C` | clear the list |
| `esc` | back to the prompt |

New tasks the tracker added since your last message are **bold** until you send a message or focus the list.

## Handing work to another agent

`/tasks take [agent]` and `/tasks give [agent]`: `take [agent]` takes over the newest unfinished list in this folder (that agent's, if named); `give [agent]` hands this list to the newest session of that agent here. Agents: `claude`, `codex`, `opencode`, `pi`, `antigravity` (`agy`). With no agent named, or `H` in the overlay, pi's own pick list shows this folder's lists (or agents, when this list has open work). The receiving agent gets one note with a short summary at its next step. See the main README for every agent's version.

## How it works

**What the tracker sees.** Each finished pi message (`message_end`) becomes a core `AgentEvent`: what you said, what the agent said, each tool call with the opening of its result. On `session_start` and `/tree`, the log is rebuilt from the current branch. The tracker gets `digestEvents()` of that log, the current list and, at the end of a turn, the agent's final reply.

**When it runs.** Core's `gate()`, the same rule as the Claude Code mod: after the first tool call of a turn, then at most every 4 tool calls and 30 s, and once when a turn that used tools settles. A turn starts at your prompt (`before_agent_start`). Tool calls are counted at `tool_execution_end`, top-level calls only. The turn ends at `agent_settled`. Runs that come due together are coalesced (250 ms). If one comes due while another is out, it runs once more afterwards. The answer is merged onto the list **as it is when the answer arrives** (core `mergeTracked`), so edits made during the call are kept. `/tree` and quitting abort a run in flight.

**Which model.** It goes through `ctx.modelRegistry.streamSimple()`, so it uses the login pi already has, with no reasoning and at most 2048 output tokens. By default it picks the newest cheap model of the provider you're on: haiku, then flash, then mini or nano, then lite or small, and never one that costs more than your current model. If none fits, it uses your current model. To override, set `TASK_PANE_PI_MODEL=provider/id` or pass `--task-pane-model provider/id`. The tracker's spend is added to pi's own usage totals (`pi.appendUsage`, kind `task-pane`), so the footer cost includes it.

**How your edits reach the agent.** Edits queue as `pending` lines in the session file, whether you make them in the overlay or the tmux pane. The extension polls the file every second. At each step boundary (`turn_end`, `agent_before_settle`), it takes them all as one note (`takeNote`) and adds it as a hidden `custom_message` (`customType: "tasklist-edit"`). The model sees it before its next call:

- **The agent is about to take another step:** the note goes now.
- **Urgent edits** ("do next", "send now"): they go at the very next boundary. If the agent was about to stop, the extension asks pi for one more step, so the agent acts on them.
- **Other edits while the agent is finishing, or while pi is idle:** they go along with your next prompt (`before_agent_start`), still as one note.

**Branches and forks.** The list is also mirrored into pi's session as a `custom` entry (`customType: "task-pane"`, never sent to the model). That happens at step boundaries while the agent runs, and shortly after changes while pi is idle. On `/tree`, the list becomes the one that branch last had, and edits queued for the other branch are dropped. A fork starts from its branch's list. A resume reads the session file, which is always the newest copy.

**The session file.** It's created the first time there's something to write (your first prompt), with `harness: "pi"`, pi's session id, `cwd` and a title (the session name or your first prompt). It's always written through core's `update()`, under the file lock.

## Files

- `src/index.ts`: the extension. It wires pi events, the `alt+t` shortcut, `/tasks` and the `--task-pane-model` flag.
- `src/controller.ts`: one session's list: tracker runs, the session file, note delivery, snapshots, usage.
- `src/convert.ts`: pi messages and session entries as `AgentEvent`s, the branch snapshot, the title.
- `src/model.ts`: choosing the tracker model, and the `Ask` over pi's registry.
- `src/pane.ts`: the overlay component, key handling and inline editing, the narrow widget, the footer status.
- `src/view.ts`: pure rendering (box, rows, scrolling, help), tested without a terminal.
- `src/keys.ts`: terminal input to core key actions.
- `test/adapter.test.ts`: unit and integration tests against a mocked pi API.
- `test/live/faux.ts` and `scripts/live.sh`: a live run of real pi with a scripted provider.

## Develop

```sh
pnpm --filter @task-pane/pi test        # node --test, no network
pnpm --filter @task-pane/pi typecheck
pnpm --filter @task-pane/pi live -- /tmp/tp-live "Write a greeting script and run it"
```

`scripts/live.sh` runs pi 1.10.0 from `node_modules`. It gives pi a throwaway `HOME`, `PI_CODING_AGENT_DIR`, session dir and `TASK_PANE_HOME` under the sandbox folder, and a scripted `faux` provider (`test/live/faux.ts`). That provider plays both the agent (two `bash` steps, then a reply that says how many task-list notes it saw) and the tracker (`faux-mini`). It needs no credentials and costs nothing, and it never touches `~/.pi` or `~/.task-pane`. Watch the same list from another tmux pane with:

```sh
TASK_PANE_HOME=/tmp/tp-live/task-pane packages/tui/bin/task-pane watch --harness pi --cwd /tmp/tp-live/work
```

## Limits

- The overlay draws over the right part of the chat; it doesn't reflow it. Hide it with `/tasks`.
- The extension has no focus or away signal from the terminal, so "new" means added since your last message (or since you last focused the list).
- In print, JSON and RPC modes, the tracker still runs and writes the session file. RPC also gets the footer status. Only the TUI has the overlay.
- Tested against pi 1.10.0.
