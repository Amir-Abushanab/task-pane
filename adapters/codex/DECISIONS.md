# Codex adapter: design decisions

Each entry gives what was chosen, why, and the alternative considered. "Verified" means checked against codex-cli 0.177.4 (its source at tag `rust-v0.177.4`, plus live runs).

1. **The plugin is generated, not committed.** `cli.ts install` writes a one-plugin marketplace to `~/.task-pane/codex-marketplace`. Its `hooks.json` and `.mcp.json` call this checkout's `.ts` files by absolute path, using the absolute path of the `node` that ran the install. `codex plugin add` copies the plugin into `~/.codex/plugins/cache/...`, which breaks relative paths and pnpm's `node_modules` links. The hook environment's `PATH` may also lack `node`. Codex's trust hash covers only those JSON files (verified: `trusted_content_hash` is per plugin dir), so later edits to the TypeScript run without a new trust prompt. The alternative is to bundle everything into the plugin dir with a build step, so trust covers the code too.

2. **Hooks: SessionStart, UserPromptSubmit, PostToolUse, Stop, SessionEnd. No PreToolUse.** A note given at PreToolUse reaches the model at the same sampling as one given at PostToolUse, and each extra hook costs about 65 ms on every tool call. The alternative is to add PreToolUse for "do next", in case a PostToolUse never comes (for example after an interrupted tool).

3. **The default tracker is `codex exec` with `gpt-6-luna` at low effort**, the catalog's "fast and affordable" model (from `codex debug models`). The run uses `--ephemeral --ignore-user-config --ignore-rules`, `--disable hooks/plugins/apps/...`, a two-line `model_instructions_file`, `-s read-only`, an empty working folder, and `TASK_PANE_TRACKER=1`. It runs on the user's own Codex login. Leaving out tools and instructions cut the prompt from about 56 KB to about 32 KB. Measured cost is about 5 K input tokens per call, mostly cached. An unknown `--disable` flag makes `codex exec` fail, so on a flag error it retries with shorter flag sets. Alternatives are `codex app-server` with a warm thread (faster, but a long-lived process), or `anthropicAsk` as the default.

4. **Recursion guard in two layers.** The tracker's `codex exec` disables hooks and skips user config, so our plugin isn't enabled. Our hook also exits at once when `TASK_PANE_TRACKER` is set. Verified live: tracker runs added no rollout files and fired no hooks.

5. **A Stop block happens at most once per turn**, tracked by turn id and by `stop_hook_active`. Later edits wait for the next prompt, or the next tool call if the agent continues. The alternative is to allow a second block when new edits arrive during the continuation, which risks a loop if a note keeps the agent from finishing.

6. **Adapter state lives in the session file under `codex`** (`turnId`, `blockedTurn`, `finalReply`, `isRerunWanted`, `transcriptPath`). Core's `reviveSession` keeps unknown keys, and one lock covers everything. A writer that rebuilds the session from typed fields only would drop this state. See the open core change below.

7. **A busy tracker gets one queued rerun, not a second process.** A claim older than 3 minutes counts as dead. If the final reply from `Stop` arrives during a run, it is kept for the rerun.

8. **Transcript enrichment reads only the agent's messages** (`response_item` / `message` / `assistant`) from the last 512 KB of the rollout, merged by timestamp into the hook log. Messages older than the oldest logged event are skipped. Hooks never see the agent's commentary between tool calls, and that commentary is the best clue to its plan. The rollout format is unstable, so anything unexpected is skipped. The alternative is the hook log alone.

9. **`update_plan` steps are merged in directly**, matched by normalized text, with statuses mapped and nothing removed. The tracker also sees the plan call in its digest. Verified live with `-c tools.update_plan.enabled=true`.

10. **`isAway` is always true**, because Codex gives hooks no focus information. New agent tasks show bold until the pane marks them seen, which is core's rule when focus is never reported.

11. **The status-line tool is visible to the model as one line** (`mcp__task_pane` in the deferred tool list, checked with `codex debug prompt-input`). Its description says it does nothing. The TUI finds providers through the MCP tool catalog, and it isn't confirmed that `disabled_tools` keeps the entrypoint discoverable. The alternative is to try `disabled_tools: ["task_pane_statusline"]` in `.mcp.json` and test the picker again.

12. **Subagent hooks** (`agent_id` set) are logged under the session id they carry, but get no notes and never block. Untested live: it isn't known whether Codex subagents share the parent's `session_id`.

13. **No skill is shipped.** A skill adds a line to the agent's context, and the design adds nothing there.

14. **`.mcp.json` passes `env_vars: ["TASK_PANE_HOME", "HOME"]`.** Codex gives MCP servers a trimmed environment. Without this, the status line ignored a custom `TASK_PANE_HOME`.

15. **The hook is a small shim that turns on Node's compile cache** before loading the rest. Measured: from about 90 ms to about 65 ms per hook.

## Possible core changes

- A typed slot for adapter state on `Session` (for example `adapter?: Record<string, unknown>`), so #6 doesn't depend on `reviveSession` keeping unknown keys.

Already in core: an optional `at` (ms) on `AgentEvent`, `sameText` exported from `tasks.ts`, and log trimming inside `appendEvent`.
