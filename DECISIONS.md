# Decisions to review

Decisions made overnight without you. Each: what I chose, why, and the alternative. Adapter-specific ones are merged in from each adapter's own notes.

## Shared core

1. **Repo at `~/Code/task-pane`, a pnpm workspace** (`packages/core`, `packages/tui`, `adapters/*`). The Claude Code mod is copied in as `adapters/claude-code`; your live copy in `~/.claude/dev-mods/…` is untouched. *Alternative:* keep the mod where it is and only share files.
2. **No build step: TypeScript runs directly** (Node ≥ 23.6 strips types; Bun and pi load TS natively). *Catch:* Node won't strip types under `node_modules`, so publishing to npm needs a build later. *Alternative:* a tsc/tsdown build now.
3. **One JSON file per session at `~/.task-pane/sessions/<harness>/<session>.json`** (override with `TASK_PANE_HOME`), written atomically under a directory lock. Every adapter and the tmux pane read and write it. The Claude Code mod's old mirror (`~/.claude/task-pane/`) stays as is. *Alternative:* a SQLite file, or a socket served by one process.
4. **Your edits travel as queued note lines in that file** (`pending`), taken by whichever adapter delivers next. "Do next" and "send now" set an urgent flag so adapters that can steer deliver at once.
5. **Hook-only harnesses get the tracker through a command or the Anthropic API.** Core has `commandAsk(cmd)` (prompt on stdin, answer on stdout) and `anthropicAsk()` (Claude Haiku 5.5, your `ant auth login` or `ANTHROPIC_API_KEY`). Each adapter picks a default that uses the harness's own login where it can.
6. **Same tracker rule as the mod**: first tool call of a turn, then every 4 tool calls and 30 s, plus once at the end of a turn that used tools.
7. **Undo keeps the tracker's later work.** Undo restores the list from before your last edit, but tasks the tracker added after that edit stay. The Claude Code mod now does the same.

## Terminal pane (`packages/tui`)

8. **No dependencies: raw ANSI drawing in the terminal's own 16 colours**, so it follows your terminal theme (done green, in progress yellow, new cyan, yours magenta). *Alternative:* Ink or OpenTUI for richer widgets.
9. **It follows the newest session for the current folder** (or a parent/child folder) and switches when a newer one starts, unless you pin one with `--session`. `--all` falls back to the newest session anywhere.
10. **Extra keys beyond the mod's:** `q` quits and `?` shows all keys. Mouse: click selects, clicking the ○/✔ mark checks off, drag reorders, wheel moves.
11. **"New" marks clear when the pane loses focus** after you've looked (terminal focus reports; tmux needs `focus-events on`). Without focus reports they stay until the adapter clears them.
12. **`open` splits tmux if you're in tmux, else Rex** (`rex split --focus=false`), else prints the command to run.
13. **Not on your PATH.** I didn't add a symlink to `~/.local/bin`; the README has the one-liner.

## Claude Code mod (`adapters/claude-code`)

14. **The repo copy is now the source of truth**, with the core's `tasks.ts` copied in by `pnpm sync:claude-code`. Your live copy in `~/.claude/dev-mods/…` was updated from it at the end of the night (see the report).
15. **The old mirror (`~/.claude/task-pane/<id>.json`) is replaced by the shared session file**, and it's two-way: the mod pulls edits from the terminal pane once a second and before each write. The mod's file API has no lock, so an edit made in both panes within the same instant can lose one. *Alternative:* a lock file via `$.process`, or make the mod the only writer and have the pane send ops through an inbox file.
16. **No licence chosen.** `claude plugin validate` warns that the plugin directory needs one; that's your call (MIT?).
17. **Your live mod was updated from the repo copy** (in `~/.claude/dev-mods/…/task-pane`), so this session now writes the shared file and accepts terminal-pane edits. Tests and validation passed first. The old hooks are backed up in `~/.task-pane/backup/claude-code-mod-hooks-before-2026-12-15/`.

## Core changes made after the adapters reported

18. **`track()` also returns the parsed answer, and `mergeTracked()` merges it onto the list as it is now**, so edits made during a slow tracker call aren't lost (Antigravity's report).
19. **"Do next" on a task that's already first still tells the agent** (OpenCode's report: it was silently dropped).
20. **The note's open-task list now says unlisted work still counts.** In the OpenCode live test the agent dropped planned work the tracker hadn't listed yet, after reading "open tasks in the order the user wants". Same wording change in the Claude Code mod.
21. Small additions: an optional `at` time on events, the event log trims itself past 512 KB, `sameText` exported.

## Adapters: the ones most worth a look

Each adapter's own `DECISIONS.md` has the full list (OpenCode 13, pi 16, Codex 15, Antigravity 16).

- **OpenCode**
  - Edits are sent as `steer` (before the next model call, even mid-turn), not `queue`. Edits made while idle ride along with your next message.
  - Tracker model: small known families first. For you that's `opencode-go/claude-haiku-5-5`, because free gateway models refused the side call. 20 s cap per try.
  - The open key is `ctrl+x k` (`<leader>k`), since `<leader>t` is taken. `/tasks` is the TUI command and `/task-pane` the server one.
  - OpenCode's plugin types are copied in locally, because installing `@opencode/plugin` pulls in Effect, Vite and Electron.
- **pi**
  - Edits go out at step boundaries (`turn_end` / settle) as one hidden message, not via `steer`, and with no debounce. In the live run, the debounce pushed an edit past the agent's last step.
  - The overlay sits top-right, and `alt+t` focuses it.
  - Tracker: the cheapest tier of your current provider. Override with `TASK_PANE_PI_MODEL`.
- **Codex**
  - The plugin is generated JSON that runs the repo's `.ts` files by absolute path. Codex's hook-trust hash covers only that JSON, so later code changes run without a new trust prompt.
  - There's no `PreToolUse` hook, which saves ~65 ms per tool call. Edits go out at `PostToolUse`, the next prompt, or a `Stop` that blocks once per turn.
  - Tracker: `codex exec --ephemeral` with `gpt-6-luna` at low effort on your Codex login. If `update_plan` is on, its steps land without a model call.
  - The status-line provider shows up to the model as one MCP tool line.
- **Antigravity**
  - Notes go in as a `systemMessage` via `injectSteps`, not as a fake user turn.
  - Tracker: `agy -p` with `gemini-4-hydrogen-low`. The tracker's own conversation is deleted afterwards.
  - The App side-pane opener tool is visible to the model (one short tool description), because I couldn't confirm the App lists an app-only tool.
  - The plugin folder holds absolute paths. Rebuild it (`pnpm --dir adapters/antigravity build-plugin`) if Node or the checkout moves.

## Handoff between agents (added 2026-12-15)

- **Who moves first (automatic mode).** Hook-based adapters (Claude Code, Codex, Antigravity, pi, OpenCode) move the list right at session start, then write the summary in the background. A second new session can't take the same list. If the agent takes its first step before the summary is ready, the note goes without it: OpenCode waits up to 8 s at the first prompt and Claude Code up to 15 s.
- **Explicit by default (changed after review).** You often run unrelated agents in one folder, so automatic takeover is off unless `TASK_PANE_CARRY_HOURS` is set. Taking a list is `/taskpane take [harness]` in Claude Code or `H` on an empty list in the terminal pane. Giving one is `H` on a list with work, or `task-pane handoff`. Pi and the Claude Code mod now write their session file at start, even when the list is empty, so the terminal pane can see a brand-new session.
- **Which list.** The newest other session whose folder resolves to the same real path, with open tasks, and not already handed on. `take` ignores age; the automatic mode only takes lists from the last N hours.
- **"New" in Claude Code.** No reply from the agent yet, no list, and no shared file yet. Startup hooks such as Rex's add messages of their own, so "no messages" was not enough; I found this in the live test.
- **Tasks arrive as the person's** (`by: user`), so the new agent's tracker doesn't drop tasks it didn't plan. Finished tasks come too, so the list's progress carries over, and the note lists them as "Already done".
- **Summary model.** Each harness's tracker model: Haiku in Claude Code, the Codex tracker model, pi's cheap model, OpenCode's tracker model. In the terminal pane's `H`/`handoff`: `TASK_PANE_ASK_CMD`, else the Anthropic API when credentials exist; `TASK_PANE_ASK=none` skips it.
- **One vocabulary (added after review).** `take [agent]` / `give [agent]` and `H` mean the same thing in every agent. The rules live in core (`takeList`, `giveList`, `findMove`, `handoffChoices`, `choiceLabel`, `agentName`), so the answers read the same everywhere. The Claude Code mod can't run Node, so it repeats them over `$.fs`; its tests check the wording matches. `H` is in the shared key map, so it can be rebound like any other key.
- **Per agent.**
  - **Codex** has no plugin commands, so it uses `!task-pane …` (its built-in shell escape). Codex sets `CODEX_THREAD_ID` for those commands, so `task-pane` knows which Codex session it's in. I linked `~/.local/bin/task-pane` so it's on `PATH`.
  - **Antigravity** has no commands either. Its pane gets a "Give or take…" button and `H`, through two tools only the pane can call (`task_pane_choices`, `task_pane_move`).
  - **OpenCode's** picker is a numbered prompt dialog, because the TUI types I could confirm have no select dialog. Unsure: OpenCode may have one now.
  - **pi** uses its own `ui.select`.
- **A handoff never wakes an idle agent.** It used to be marked urgent; now the note waits for the next prompt or step, the same in every agent.
- **Giving from Claude Code.** The mod writes the other session's file with tmp + rename and waits up to 2 s for that agent's lock. It can't take the lock itself, because `$.fs` can't make folders. Small race: if that agent writes in the same moment, the handoff can be lost; giving again fixes it.
- **Live check.** In real Codex, `!task-pane take claude` worked. It also showed that Codex's `!` shell doesn't inherit variables Codex was started with (my test `TASK_PANE_HOME` was ignored). As a result, that test briefly took this session's real list into a test Codex session. I deleted the test session and cleared the mark.
- **Not built:** handing off to an agent that isn't running yet (start it, then `take`), and moving the conversation itself.

## Tracker timing after the first live tests (2026-12-15)

- **A written plan triggers the tracker at the end of the turn.** Before, a turn that only wrote a plan and used no tools didn't update the list until the next turn that did. In pi and OpenCode the plan showed up late. Now a reply with two or more list items (`-`, `*`, `1.`, `- [ ]`) counts too, in every agent (`looksLikePlan` in core, also used by the Claude Code mod). The list then changes as the conversation goes on.
- **Hypothetical plans stay out, on purpose.** "Let's make up some tasks" runs the tracker now, but the tracker still only lists work the agent means to do. You confirmed that's the behaviour you want.

## Not done, on purpose

- **The Claude-style hook kit for Copilot, Droid and Grok Build**, which the research suggested next. You asked for the five researched harnesses, and your Claude weekly limit was at 80 % during the night.
- **No git repo, no commits, no license.** All three are yours to decide.

## Known issues found while testing

- **Claude Code pane, fixed:** a paste into the add or edit field used to go to the prompt, because Claude Code never hands a paste to a pane's keys. While the editor is open, the mod now takes the paste from the prompt, puts it in the field at the cursor (as one line), and gives the pane the keys back. Checked live.
- **Antigravity:** your Gemini weekly quota is used up until Dec 20, so a real tracker answer through `agy` and the App's side panel are untested.
- **pi:** no API key was available, so it was tested live with pi's scripted fake model, not a real one.
