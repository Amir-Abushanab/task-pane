# Design decisions

Each entry gives what was chosen, why, and the alternative considered. Each adapter has its own `DECISIONS.md` with more detail. This file covers the shared parts and the main adapter choices.

## Shared core

1. **A pnpm workspace.** The repo holds `packages/core`, `packages/tui` and `adapters/*`. The Claude Code mod lives in the repo as `adapters/claude-code`. The alternative was to keep the mod separate and share only some files.
2. **No build step.** TypeScript runs directly: Node 23.6 and later strip types, and Bun and pi load TS natively. Node won't strip types under `node_modules`, so publishing to npm will need a build. The alternative was a tsc or tsdown build from the start.
3. **One JSON file per session**, at `~/.task-pane/sessions/<harness>/<session>.json` (override the root with `TASK_PANE_HOME`). Writes are atomic and happen under a directory lock. Every adapter and the terminal pane read and write this file. Alternatives were a SQLite file, or a socket served by one process.
4. **Edits are queued as note lines in the session file** (`pending`). Whichever adapter delivers next takes them. "Do next" and "send now" set an urgent flag, so adapters that can steer deliver at once.
5. **Hook-only harnesses reach the tracker through a command or the Anthropic API.** Core has `commandAsk(cmd)` (prompt on stdin, answer on stdout) and `anthropicAsk()` (Claude Haiku 5.5, using `ant auth login` or `ANTHROPIC_API_KEY`). Each adapter defaults to the harness's own login where it can.
6. **The tracker runs on the same schedule in every adapter:** at the first tool call of a turn, then every 4 tool calls and 30 s, plus once at the end of a turn that used tools.
7. **Undo keeps the tracker's later work.** Undo restores the list from before the last user edit. Tasks the tracker added after that edit stay. The Claude Code mod behaves the same way.

## Terminal pane (`packages/tui`)

8. **No dependencies.** The pane draws with raw ANSI in the terminal's 16 colours, so it follows the terminal theme (done green, in progress yellow, new cyan, user-added magenta). The alternative was Ink or OpenTUI for richer widgets.
9. **Session choice.** The pane follows the newest session for the current folder (or a parent or child folder) and switches when a newer one starts. `--session` pins one. `--all` falls back to the newest session anywhere.
10. **Extra keys.** Beyond the mod's keys, `q` quits and `?` lists all keys. With the mouse, a click selects, clicking the ○/✔ mark checks a task off, dragging reorders and the wheel scrolls.
11. **"New" marks clear when the pane loses focus** after it has been seen. This uses terminal focus reports, so tmux needs `focus-events on`. Without focus reports the marks stay until the adapter clears them.
12. **`open`** splits the tmux window inside tmux, otherwise uses Rex (`rex split --focus=false`), otherwise prints the command to run.
13. **No PATH install.** Installing doesn't add `task-pane` to `PATH`. The README has the one-line symlink.

## Claude Code mod (`adapters/claude-code`)

14. **The repo copy is the source of truth.** `pnpm sync:claude-code` copies core's `tasks.ts` into it.
15. **The shared session file replaces the mod's old mirror** (`~/.claude/task-pane/<id>.json`). Sync is two-way: the mod pulls edits from the terminal pane once a second and before each write. The mod's file API has no lock, so if both panes edit in the same instant, one edit can be lost. Alternatives were a lock file through `$.process`, or making the mod the only writer and having the pane send operations through an inbox file.
16. **Pasting into the add or edit field.** Claude Code never passes a paste to a pane's keys, so a paste went to the prompt. While the editor is open, the mod now takes the paste from the prompt, inserts it at the cursor as one line and gives the pane its keys back.

## Core changes from adapter testing

17. **`track()` also returns the parsed answer, and `mergeTracked()` merges it onto the current list.** Edits made during a slow tracker call are no longer lost. (Found in the Antigravity adapter.)
18. **"Do next" on a task that is already first still tells the agent.** It used to be dropped. (Found in the OpenCode adapter.)
19. **The note's open-task list says unlisted work still counts.** In an OpenCode test, the agent dropped planned work the tracker hadn't listed yet after reading "open tasks in the order the user wants". The Claude Code mod uses the same wording.
20. **Smaller changes:** events have an optional `at` time, the event log trims itself past 512 KB, and `sameText` is exported.

## Adapters: main choices

Each adapter's `DECISIONS.md` has the full list: [OpenCode](adapters/opencode/DECISIONS.md), [pi](adapters/pi/DECISIONS.md), [Codex](adapters/codex/DECISIONS.md), [Antigravity](adapters/antigravity/DECISIONS.md).

- **OpenCode**
  - Edits are sent with `steer`, which delivers before the next model call, even mid-turn. `queue` would wait for the turn to end. Edits made while idle go with the next user message.
  - The tracker prefers small models from known families. Free gateway models refuse the side call, so they are skipped. Each try is capped at 20 s.
  - The open key is `ctrl+x k` (`<leader>k`), because `<leader>t` is taken. `/tasks` is the TUI command and `/task-pane` the server command.
  - OpenCode's plugin types are declared locally, because installing `@opencode/plugin` pulls in Effect, Vite and Electron.
- **pi**
  - Edits go out at step boundaries (`turn_end` or settle) as one hidden message, without `steer` and without a debounce. In testing, a debounce pushed an edit past the agent's last step.
  - The overlay sits top-right, and `alt+t` focuses it.
  - The tracker uses the cheapest tier of the current provider. Override it with `TASK_PANE_PI_MODEL`.
- **Codex**
  - The plugin is generated JSON that runs the repo's `.ts` files by absolute path. Codex's hook-trust hash covers only that JSON, so later code changes run without a new trust prompt.
  - There is no `PreToolUse` hook, which saves about 65 ms per tool call. Edits go out at `PostToolUse`, at the next prompt, or through a `Stop` that blocks once per turn.
  - The tracker is `codex exec --ephemeral` with `gpt-6-luna` at low effort, on the user's Codex login. If `update_plan` is enabled, its steps are merged without a model call.
  - The status-line provider is visible to the model as one MCP tool line.
- **Antigravity**
  - Notes go in as a `systemMessage` through `injectSteps`, so they don't appear as a user turn.
  - The tracker is `agy -p` with `gemini-4-hydrogen-low`. The tracker's conversation is deleted afterwards.
  - The tool that opens the App side pane is visible to the model (one short tool description). It isn't confirmed that the App lists an app-only tool.
  - The plugin folder holds absolute paths. Rebuild it with `pnpm --dir adapters/antigravity build-plugin` if Node or the checkout moves.

## Handoff between agents

- **Explicit by default.** Unrelated agents often run in the same folder, so automatic takeover is off unless `TASK_PANE_CARRY_HOURS` is set. To take a list, use `/taskpane take [harness]` in Claude Code or press `H` on an empty list in the terminal pane. To give one, press `H` on a list with work, or run `task-pane handoff`. Pi and the Claude Code mod write their session file at start, even with an empty list, so the terminal pane can see a new session.
- **Automatic mode.** When it is on, the hook-based adapters (Claude Code, Codex, Antigravity, pi, OpenCode) move the list at session start and write the summary in the background. A second new session can't take the same list. If the agent's first step comes before the summary is ready, the note goes without it. OpenCode waits up to 8 s at the first prompt, Claude Code up to 15 s.
- **Which list.** The newest other session whose folder resolves to the same real path, has open tasks, and hasn't been handed on. `take` ignores age. Automatic mode only takes lists from the last N hours.
- **"New" session in Claude Code.** A session counts as new when the agent hasn't replied yet, there is no list and no shared file. Startup hooks, such as Rex's, add messages of their own, so "no messages" isn't a reliable test.
- **Tasks arrive as the user's** (`by: user`), so the new agent's tracker keeps tasks it didn't plan. Finished tasks come too, so progress carries over, and the note lists them as "Already done".
- **Summary model.** Each harness uses its tracker model: Haiku in Claude Code, the Codex tracker model, pi's cheap model, OpenCode's tracker model. The terminal pane's `H` and `task-pane handoff` use `TASK_PANE_ASK_CMD`, else the Anthropic API when credentials exist. `TASK_PANE_ASK=none` skips the summary.
- **One vocabulary.** `take [agent]`, `give [agent]` and `H` mean the same in every agent. The rules live in core (`takeList`, `giveList`, `findMove`, `handoffChoices`, `choiceLabel`, `agentName`), so the replies read the same everywhere. The Claude Code mod can't run Node, so it reimplements them over `$.fs`, and its tests check that the wording matches. `H` is in the shared key map and can be rebound.
- **Per agent.**
  - **Codex** has no plugin commands, so it uses `!task-pane …` (its built-in shell escape). This needs `task-pane` on `PATH`. Codex sets `CODEX_THREAD_ID` for these commands, so `task-pane` knows which Codex session it runs in. Codex's `!` shell doesn't inherit environment variables Codex was started with, so a custom `TASK_PANE_HOME` is ignored there.
  - **Antigravity** has no commands either. Its pane has a "Give or take…" button and `H`, backed by two tools only the pane can call (`task_pane_choices`, `task_pane_move`).
  - **OpenCode** uses a numbered prompt dialog as its picker, because the known TUI types have no select dialog. OpenCode may have added one since.
  - **pi** uses its own `ui.select`.
- **A handoff never wakes an idle agent.** The note waits for the next prompt or step, in every agent.
- **Giving from Claude Code.** The mod writes the other session's file with a temp file and rename, and waits up to 2 s for that agent's lock. It can't take the lock itself, because `$.fs` can't create folders. If the other agent writes in the same instant, the handoff can be lost. Giving again fixes it.
- **Not built:** handing off to an agent that isn't running yet (start it, then `take`), and moving the conversation itself.

## Tracker timing

- **A written plan triggers the tracker at the end of the turn.** A reply with two or more list items (`-`, `*`, `1.`, `- [ ]`) counts, in every agent (`looksLikePlan` in core, also used by the Claude Code mod). Before this, a turn that wrote a plan without using tools didn't update the list until a later turn used tools.
- **Hypothetical plans stay off the list.** A message like "let's make up some tasks" runs the tracker, but the tracker only lists work the agent intends to do.

## Open questions

- **License.** None is chosen yet. `claude plugin validate` warns that the plugin directory needs one.
- **More harnesses.** A shared Claude-style hook kit for Copilot, Droid and Grok Build is not built.

## Known issues

- **Antigravity:** a real tracker answer through `agy` and the App's side panel are untested.
- **pi:** tested only with pi's scripted fake model, not a real one.
