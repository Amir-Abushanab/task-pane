# Codex adapter: decisions to review

Each entry gives what I chose, why, and the alternative. Verified means checked against codex-cli 0.177.4 (its source at tag `rust-v0.177.4`, plus live runs).

1. **The plugin is generated, not committed.** `cli.ts install` writes a one-plugin marketplace to `~/.task-pane/codex-marketplace`. Its `hooks.json` and `.mcp.json` call this checkout's `.ts` files by absolute path, using the absolute `node` that ran the install. *Why:* `codex plugin add` copies the plugin into `~/.codex/plugins/cache/...`, so relative paths and pnpm's `node_modules` links break. The hook environment's `PATH` may also lack your `node`. *Catch:* Codex's trust hash covers only those JSON files (verified: `trusted_content_hash` is per plugin dir), so later edits to the TypeScript run without asking for trust again. *Alternative:* bundle everything into the plugin dir with a build step, so trust would cover the code too.

2. **Hooks: SessionStart, UserPromptSubmit, PostToolUse, Stop, SessionEnd. No PreToolUse.** *Why:* a note given at PreToolUse reaches the model at the same next sampling as one given at PostToolUse, and each extra hook costs about 65 ms on every tool call. *Alternative:* add PreToolUse for "do next", in case a PostToolUse never comes (for example after an interrupted tool).

3. **Default tracker: `codex exec` with `gpt-6-luna` at low effort**, the catalog's "fast and affordable" model (from `codex debug models`). The run uses `--ephemeral --ignore-user-config --ignore-rules`, `--disable hooks/plugins/apps/...`, a two-line `model_instructions_file`, `-s read-only`, an empty working folder, and `TASK_PANE_TRACKER=1`. *Why:* it runs on your own login, and leaving out tools and instructions cut the prompt from about 56 KB to about 32 KB. Measured: about 5 K input tokens per call, mostly cached. An unknown `--disable` flag makes `codex exec` fail, so on a flag error it retries with shorter flag sets. *Alternative:* `codex app-server` with a warm thread (faster, but a long-lived process), or `anthropicAsk` as the default.

4. **Recursion guard in two layers:** the tracker's own `codex exec` disables hooks and skips user config (so our plugin isn't enabled), and our hook also exits at once when `TASK_PANE_TRACKER` is set. Verified live: tracker runs added no rollout files and fired no hooks.

5. **A Stop block happens at most once per turn**, by turn id and also by `stop_hook_active`. Edits made after that wait for the next prompt (or the next tool call if the agent goes on). *Alternative:* allow a second block when new edits arrive during the continuation. That risks loops if a note keeps the agent from finishing.

6. **The adapter's own state lives in the session file under `codex`** (`turnId`, `blockedTurn`, `finalReply`, `isRerunWanted`, `transcriptPath`). *Why:* core's `reviveSession` keeps unknown keys, and one lock covers everything. *Risk:* a writer that rebuilds the session from typed fields only would drop it. See the core wish below.

7. **A busy tracker gets a single queued rerun, not a second process**, and a claim older than 3 minutes counts as dead. The final reply from `Stop` is kept for the rerun if it arrived during a run.

8. **Transcript enrichment reads only the agent's messages** (`response_item` / `message` / `assistant`) from the last 512 KB of the rollout, merged by timestamp into the hook log. Messages older than the oldest logged event are skipped. *Why:* hooks never see the agent's commentary between tool calls, and that commentary is the best clue to its plan. The rollout format is unstable, so anything unexpected is skipped. *Alternative:* the hook log only.

9. **`update_plan` steps are merged straight in** (matched by normalized text, statuses mapped, nothing removed), and the tracker sees the plan call in its digest too. Verified live with `-c tools.update_plan.enabled=true`.

10. **`isAway` is always true** (Codex gives hooks no focus information). New agent tasks show bold until the pane marks them seen, which is core's rule for "focus never reported".

11. **The status-line tool is visible to the model as one line** (`mcp__task_pane` in the deferred tool list, checked with `codex debug prompt-input`). Its description says it does nothing. *Why:* the TUI finds providers through the MCP tool catalog, and I couldn't confirm that `disabled_tools` keeps the entrypoint discoverable. *Alternative:* try `disabled_tools: ["task_pane_statusline"]` in `.mcp.json` and test the picker again.

12. **Subagent hooks** (`agent_id` set) are logged under the session id they carry, but get no notes and never block. Untested live: I don't know whether Codex subagents share the parent's `session_id`.

13. **No skill shipped.** A skill adds a line to the agent's context, and the design says the agent gets nothing.

14. **The `.mcp.json` passes `env_vars: ["TASK_PANE_HOME", "HOME"]`.** Codex gives MCP servers a trimmed environment. Without this, a custom `TASK_PANE_HOME` was ignored by the status line (found live).

15. **The hook is a tiny shim that turns on Node's compile cache** before loading the rest. Measured: about 90 ms → about 65 ms per hook.

## Core changes I'd want

- A typed slot for adapter state on `Session` (e.g. `adapter?: Record<string, unknown>`), so #6 doesn't depend on `reviveSession` keeping unknown keys.
- `AgentEvent` with an optional `at` (ms). I add it locally as `LoggedEvent` to merge the transcript.
- Exporting `sameText` from `tasks.ts` (`plan.ts` copies it).
- `appendEvent` could trim the log itself. The tracker does it now, outside the lock, so an append racing a trim can be lost.
