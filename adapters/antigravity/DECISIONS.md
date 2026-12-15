# Antigravity adapter: design decisions

Each entry gives what was chosen, why, and the alternative considered.

1. **Notes go in as `systemMessage`, not `userMessage`.** `PreInvocation` returns `injectSteps: [{ systemMessage: { systemMessage: note } }]`. Checked live: Antigravity wraps it as "a SYSTEM_MESSAGE not actually sent by the user… injected by a PreInvocation hook", and the note itself says "The user edited your task list", so the model learns both who and what. A user message would show as a turn the person never typed. The alternative is `TASK_PANE_AGY_NOTE_AS=user`. Untested: whether Gemini follows a system note as readily as a user one.

2. **Notes are delivered at the next `PreInvocation`**, which runs before every model call, not only at turn start. `PostInvocation` is not used. It would add a hook run per step and deliver no sooner. "Send now" only sets the urgent flag, because a hook can't wake an idle agent. The alternative is a plugin sidecar calling `agentapi send-message`. That works only in the App, sidecars must be enabled in `config.json`, and it posts a message, probably as the user.

3. **The default tracker is `agy -p` with `gemini-4-hydrogen-low --effort low`.** `agy models` lists only Gemini 4 Hydrogen low, medium, high and xhigh, and low is the cheapest. The model name is hard-coded (with an env override) instead of read from `agy models` on each run, which would be a network call. If Google renames the models, the tracker fails visibly in the status line. The alternative is `TASK_PANE_ASK=anthropic`.

4. **No `--json-schema` on the tracker's `agy` run.** It would force the answer's shape, but its interaction with `-p`'s `finish` tool is untested. `parseSync` already extracts JSON from prose. Worth trying.

5. **Recursion guard by environment variable** (`TASK_PANE_TRACKER=1`). Checked live that `agy` passes its environment to hook commands. The tracker also runs in an empty folder, so no workspace plugins, rules or `AGENTS.md` load. Other global hooks the user has still see the tracker's run.

6. **The tracker's conversation is deleted afterwards** (`agy conversations clean --yes <id>`, then its `brain/<id>` folder). Checked live. `agy`'s `cache/last_conversations.json` keeps a stale entry only for the tracker's own folder, so `agy -c` in other projects is unaffected. The alternative is to keep them (`TASK_PANE_AGY_KEEP=1`).

7. **The digest comes from Antigravity's transcript first and our event log second.** `transcript_full.jsonl` is undocumented but holds the agent's words between tool calls, which hooks never see. The parser is tolerant. If it yields nothing, the hook log (user prompts, tool calls with results, final replies) is used. Harness nudges ("You did not call any tools…") and the `finish` tool are dropped.

8. **The tracker merges onto the list as it is when the answer arrives**, not onto the snapshot it sent. The adapter uses core's `syncPrompt`, `parseSync`, `mergeSync`, `markNew` and `recordTrack` directly instead of `track()`, which merges onto its input. Otherwise an edit made during the roughly 10 s call would be lost. Core's `track()` now also returns the parsed answer for this case.

9. **`isAway` is always false**, so the tracker never marks tasks new. The hooks can't tell whether the person is looking. The pane's `look` call still clears marks set by others.

10. **Subagents fold into the root conversation** (`rootConversationId`). Their tool calls feed the root's list and gate, and notes go only to the root agent. The root's transcript path is derived by swapping the id in the subagent's path. Unverified, since no subagent ran in testing.

11. **A generated plugin folder with absolute paths**, built by `build-plugin`, rather than a static folder in the repo. Hook commands must be relative to the plugin root, and `agy plugin install` copies the folder. So a small launcher (`bin/task-pane-agy`) holds the absolute paths of Node, `cli.ts` and `agy`. The `agy` path matters because the App may run hooks with a short `PATH`. Rebuild after moving the checkout or changing Node. The alternative is to bundle into one `.mjs`, which needs a bundler.

12. **A hand-rolled stdio MCP server, without the SDK.** It speaks newline-delimited JSON-RPC with eight methods, which avoids the SDK and zod as dependencies. The alternative is `@modelcontextprotocol/sdk` with the `ext-apps` helpers, if the App needs more of the protocol.

13. **The opener tool `task_pane` is visible to the model** (`visibility: ["model","app"]`). Its description tells the model to call it only when asked. The state and edit tools are app-only. It isn't known whether the App lists an `aux_pane` entrypoint whose tool is app-only. The safe choice costs one short tool description in the agent's context, or possibly just its name, since Antigravity lazy-loads MCP tools. The alternative is app-only, if the Plugins menu still offers it.

14. **The pane follows the most recently updated Antigravity conversation**, with a picker when there are several. An MCP server isn't told which conversation its view sits beside. When the agent opens the pane, `tool-input` doesn't carry the id either, because the model doesn't know it.

15. **The view polls every 1.5 s, one tool call at a time**, within the limit of 4 calls per view. The server saves edits at once, since there is no close notification. Dragging shows a line marker, and a row tint for "nest inside". It doesn't animate, because the list re-renders from the server's state.

16. **No seeding from Antigravity's own `task.md` artifact or task groups.** They are undocumented, and the tracker rebuilds a list within one tool call anyway.
