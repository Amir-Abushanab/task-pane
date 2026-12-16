# task-pane for Codex CLI

Shows what Codex is working on as an editable task list in a tmux pane next to it. A separate model call (the tracker) builds the list from a digest of the conversation. Codex makes no tool calls for it, and nothing is added to its context. When you reorder, check off, edit, add or delete tasks, Codex receives your edits as one short note on its next step.

The adapter is a Codex plugin with three parts:

- Hooks (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SessionEnd`) log events, decide when the tracker should run, and deliver your notes.
- A status-line provider, which is a small MCP server, shows task progress and the checklist in the Codex footer.
- The shared pane (`packages/tui`, `task-pane watch`) is where you edit the list.

Tested with codex-cli 0.177.4 and Node 26.

## Install

From npm: `npm i -g task-pane && task-pane install codex`. The steps below are for running from a clone.

```sh
cd ~/Code/task-pane && pnpm install
node adapters/codex/src/cli.ts install          # writes ~/.task-pane/codex-marketplace
codex plugin marketplace add ~/.task-pane/codex-marketplace
codex plugin add task-pane@task-pane
```

`install --apply` runs the two `codex plugin` commands for you. `--dir <path>` writes the marketplace to a different location.

The generated plugin contains only three JSON files. They refer to this checkout, and to the `node` that ran `install`, by absolute path. You don't need to reinstall after editing the TypeScript or running `git pull`. Re-run `install` and `codex plugin add` only if you move the repo or change Node versions.

### Trust the hooks

Codex doesn't run plugin hooks until you trust them, and this applies to `codex exec` too. Untrusted hooks are skipped without any error. The next time you start `codex` interactively, it asks:

> Hooks need review — 5 hooks are new or changed. › 1. Review hooks  2. Trust all and continue  3. Continue without trusting

Choose **Trust all**, or choose **Review hooks** and press `t`. You can also do this later by opening `/hooks` and pressing `t`. Codex stores the trust setting in `~/.codex/config.toml` under `[hooks.state."task-pane@task-pane:hooks.json:…"]`. If the generated `hooks.json` changes, you need to trust it again.

### Status line (optional)

Custom status lines are experimental in Codex 0.177.

1. Enable **Custom status line** in `/experimental` and restart `codex`. For a single run, use `codex --enable tui_extensions_statusline` instead.
2. In `/statusline`, choose **Choose a status line provider**, then **task-pane · task-pane@task-pane**.

The checklist wraps to fit the footer:

```
 Tasks 1/4 · ✔ Create a.txt · ▶ Create b.txt · ○ Create c.txt · ○ Reply with a summary
```

If the checklist is longer than the footer can show, use the side pane to see all of it.

### The pane

Run one of these inside tmux, from the project folder:

```sh
~/Code/task-pane/packages/tui/bin/task-pane open --harness codex    # splits the window (tmux or Rex)
~/Code/task-pane/packages/tui/bin/task-pane watch --harness codex   # or run it in a split you made
```

The pane shows the newest Codex session for the current folder. To choose a different one, pass `--session <thread-id>`.

## Handing work to another agent

Codex has no plugin commands, so run these as shell escapes. `take [agent]` takes over the newest unfinished list in this folder, or that agent's newest list if you name one. `give [agent]` hands this list to the newest session of that agent in this folder. Agents are `claude`, `codex`, `opencode`, `pi` and `antigravity` (`agy`). For example, `!task-pane take claude` or `!task-pane give pi`.

Codex sets `CODEX_THREAD_ID`, which tells the command which session it was run from. `task-pane` is the terminal pane's command (`~/Code/task-pane/packages/tui/bin/task-pane`), so link it onto your `PATH`. The receiving agent gets one note with a short summary on its next step. See the main README for how this works with each agent.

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

Each tracker call through Codex runs `codex exec --ephemeral`, so nothing is added to your history. It runs with `--ignore-user-config`, with hooks, plugins and most tools disabled, and in an empty working folder. It also sets `TASK_PANE_TRACKER=1`, which makes task-pane's hooks do nothing even if they load. A call costs about 5K input tokens (mostly cached) and 20–40 output tokens.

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

### When the tracker runs

The schedule comes from core's `gate()`. The tracker runs on the first tool call of a turn, then at most once every 4 tool calls and 30 s, and once more when a turn that used tools ends. That last run also sees the agent's final reply.

Only one tracker runs per session at a time. If a run comes due while another is in progress, a single rerun is queued. A claim older than 3 minutes is treated as a crashed run.

### What the tracker reads

The tracker reads the newest 120 events from the hook log: prompts, tool calls with clipped inputs and outputs, and final replies. It adds the agent's commentary between tool calls from Codex's rollout file (`transcript_path`), placed by timestamp. The rollout format isn't a stable interface, so unreadable lines are skipped.

If you enable Codex's plan tool (`[tools.update_plan] enabled = true`), each `update_plan` call goes straight onto the list without a model call.

### Delivering your edits

The next `PostToolUse` or `UserPromptSubmit` hook returns the queued note once as `additionalContext` and clears the queue. If edits are still queued when Codex is about to stop, the `Stop` hook returns `decision: "block"` with the note, so Codex continues and acts on it. This happens at most once per turn, which the hook enforces by checking `stop_hook_active` and the turn id. "Do next" and "send now" edits are delivered the same way, so they wait at most one step.

Tool calls from subagents (hooks with an `agent_id`) are logged for the tracker. Subagents never receive notes and never block.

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

In `codex exec`, stderr shows hook status lines such as `hook: PostToolUse Completed` and `hook: Stop Blocked`.

## Uninstall

```sh
codex plugin remove task-pane@task-pane
codex plugin marketplace remove task-pane
```

## Tests

Run `pnpm test` and `pnpm typecheck` in this folder. The tests use fake hook payloads and a fake model. One end-to-end test runs the real hook command and its detached tracker with a fake `TASK_PANE_ASK_CMD`.
