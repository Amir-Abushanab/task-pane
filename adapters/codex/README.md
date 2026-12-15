# task-pane for Codex CLI

A task list of what Codex is doing, in a tmux pane beside it that you can edit. A cheap side model call (the *tracker*) works out the list from a digest of the conversation. Codex itself makes no tool calls for it and gets nothing added to its context. When you reorder, check off, edit, add or delete tasks, Codex gets your edits as **one short note** at its next step.

It comes as a Codex **plugin** with three parts:

- **Hooks** (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd`). They log what happened, decide when the tracker is due, and deliver your notes.
- **A status-line provider**, a small MCP server. The Codex footer shows task progress and the checklist.
- **The shared pane** (`packages/tui`, `task-pane watch`), where you edit the list.

Tested with codex-cli 0.177.4 and Node 26.

## Install

```sh
cd ~/Code/task-pane && pnpm install
node adapters/codex/src/cli.ts install          # writes ~/.task-pane/codex-marketplace
codex plugin marketplace add ~/.task-pane/codex-marketplace
codex plugin add task-pane@task-pane
```

`install --apply` runs the two `codex plugin` commands for you. `--dir <path>` writes the marketplace somewhere else.

The generated plugin holds only three JSON files. They point at this checkout by absolute path (and at the `node` that ran `install`). So you don't need to reinstall after you edit or `git pull` the TypeScript. Re-run `install` and `codex plugin add` only if you move the repo or change Node.

### Trust the hooks (once)

Codex runs no plugin hook until you trust it, and that includes `codex exec`. Until then nothing happens, and **you see no error**. The next time you start interactive `codex`, it asks:

> Hooks need review — 5 hooks are new or changed. › 1. Review hooks  2. Trust all and continue  3. Continue without trusting

Pick **Trust all**, or **Review hooks** and press `t`. You can also open `/hooks` later and press `t`. Codex saves the trust in `~/.codex/config.toml` under `[hooks.state."task-pane@task-pane:hooks.json:…"]`. If the generated `hooks.json` changes, you have to trust it again.

### Status line (optional)

Custom status lines are experimental in Codex 0.177:

1. Turn on **Custom status line** in `/experimental` and restart `codex`. For a single run, use `codex --enable tui_extensions_statusline` instead.
2. In `/statusline`, pick **Choose a status line provider**, then **task-pane · task-pane@task-pane**.

The checklist wraps to fit the footer.

```
 Tasks 1/4 · ✔ Create a.txt · ▶ Create b.txt · ○ Create c.txt · ○ Reply with a summary
```

View the full checklist in the side pane when it exceeds the footer's available rows.

### The pane

Run this inside tmux, from the project folder:

```sh
~/Code/task-pane/packages/tui/bin/task-pane open --harness codex    # splits the window (tmux or Rex)
~/Code/task-pane/packages/tui/bin/task-pane watch --harness codex   # or run it in a split you made
```

The pane shows the newest Codex session for the current folder. To pick a different one, pass `--session <thread-id>`.

## Handing work to another agent

Codex has no plugin commands, so type them as shell escapes: `take [agent]` takes over the newest unfinished list in this folder (that agent's, if named); `give [agent]` hands this list to the newest session of that agent here. Agents: `claude`, `codex`, `opencode`, `pi`, `antigravity` (`agy`). `!task-pane take claude` or `!task-pane give pi`. Codex tells the command which session it was typed in (`CODEX_THREAD_ID`). `task-pane` is the terminal pane's command (`~/Code/task-pane/packages/tui/bin/task-pane`; link it onto your `PATH`). The receiving agent gets one note with a short summary at its next step. See the main README for every agent's version.

## Choosing the tracker model

The hooks read these variables from the environment `codex` was started in:

| variable | effect |
|---|---|
| *(none)* | `codex exec` on your own Codex login, model `gpt-6-luna`, low reasoning effort |
| `TASK_PANE_CODEX_MODEL`, `TASK_PANE_CODEX_EFFORT` | a different Codex model or effort |
| `TASK_PANE_ASK=anthropic` | Claude Haiku 5.5 via `anthropicAsk()` (`ANTHROPIC_API_KEY` or `ant auth login`) |
| `TASK_PANE_ASK_CMD="…"` | any command that reads the prompt on stdin and writes the answer on stdout |
| `TASK_PANE_CODEX_BIN` | path to `codex`, if it isn't on `PATH` or in `~/.local/bin` |
| `TASK_PANE_HOME` | where session files live (default `~/.task-pane`) |

Each tracker call through Codex runs `codex exec --ephemeral`, so it leaves nothing in your history. It also runs with `--ignore-user-config`, hooks, plugins and most tools turned off, an empty working folder, and `TASK_PANE_TRACKER=1` set, which makes our hooks do nothing even if they load. Measured cost: about 5 K input tokens per call, mostly cached, and 20–40 output tokens.

## How it works

```
codex ── hook (≈65 ms, node) ──► ~/.task-pane/sessions/codex/<thread>.events.jsonl  (append)
   │                         └─► ~/.task-pane/sessions/codex/<thread>.json          (locked update)
   │                                  ▲            │ due? claim tracker.runningSince
   │                                  │            ▼
   │                       tracker.ts (detached) ── digest(events + transcript commentary)
   │                                  │            └─ ask: codex exec --ephemeral …
   │                                  └── merge answer onto the *current* list
   ├── status line MCP server ◄── reads <thread>.json each second
   └── task-pane watch (tmux) ── your edits ──► pending note lines in <thread>.json
```

- **When the tracker runs** follows core's `gate()`: on the first tool call of a turn, then at most once every 4 tool calls and 30 s, and once when a turn that used tools ends (that run also sees the agent's final reply). Only one tracker runs per session at a time. If a run comes due while one is busy, it is queued as a single rerun. A claim older than 3 minutes counts as a crashed run.
- **What the tracker reads**: the newest 120 events from the hook log (prompts, tool calls with clipped inputs and outputs, final replies). Codex's rollout file (`transcript_path`) adds the agent's commentary between tool calls, slotted in by time. The rollout format isn't a stable interface, so lines that can't be read are skipped.
- **`update_plan`**: if you turn on Codex's plan tool (`[tools.update_plan] enabled = true`), each plan goes straight onto the list with no model call.
- **Delivering your edits**: the next `PostToolUse` or `UserPromptSubmit` returns the queued note once as `additionalContext`, and the queue is cleared. If edits are still waiting when Codex is about to stop, `Stop` answers `decision: "block"` with the note, so Codex keeps going and acts on it. That happens at most once per turn: the hook checks `stop_hook_active` and the turn id. "Do next" and "send now" edits go out the same way, so they aren't delayed by more than one step.
- **Subagents** (hooks with an `agent_id`): their tool calls are logged for the tracker, but they never receive notes and never block.

## Files

| file | role |
|---|---|
| `src/hook.ts` → `src/hook-main.ts` | the hook command: stdin JSON → `handle()` → stdout JSON; always exits 0 |
| `src/handle.ts` | per-event logic (log, gate, plan, notes, Stop block) |
| `src/spawn.ts`, `src/tracker.ts` | detached tracker run; `runTracker()` |
| `src/ask.ts` | `codexAsk()` (`codex exec --json`), `pickAsk()` |
| `src/transcript.ts` | rollout commentary, merged into the event log |
| `src/plan.ts` | `update_plan` → list |
| `src/statusline.ts` | the MCP status-line provider |
| `src/state.ts` | adapter fields kept in the session file under `codex` |
| `src/cli.ts` | `install`, `status [<thread>]`, `track <thread>` (run the tracker now) |

## Debugging

```sh
node adapters/codex/src/cli.ts status          # newest Codex session: list, queued edits, tracker stats and last error
tail ~/.task-pane/logs/codex-tracker.log       # crashes of the detached tracker
codex exec --dangerously-bypass-hook-trust …   # try the hooks without trusting them (one run only)
```

In `codex exec`, stderr shows `hook: PostToolUse Completed`, `hook: Stop Blocked` and so on.

## Uninstall

```sh
codex plugin remove task-pane@task-pane
codex plugin marketplace remove task-pane
```

## Tests

`pnpm test` and `pnpm typecheck` in this folder. The tests feed fake hook payloads and use a fake model. One end-to-end test runs the real hook command and its detached tracker with a fake `TASK_PANE_ASK_CMD`.
