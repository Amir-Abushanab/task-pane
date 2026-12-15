# OpenCode adapter: decisions to review

Each: what I chose, why, and the alternative.

1. **Edits go to the agent with `delivery: "steer"`, not `"queue"`.** OpenCode 2.5.1 documents steer as "delivers before the agent's next model call, even mid-work" and queue as "waits until the agent finishes its current work". The contract is "at its next step", so steer; with `resume: false` it still never starts a turn. Verified live: a "do next" made mid-turn reached the agent before its next call. *Alternative:* `queue` (edits land only after the turn); or `ctx.session.instructions.entry.put` (a standing `<context>` block, not a one-off note).

2. **Edits made while the agent is idle wait for your next message** (sent from the `prompt` hook, so they arrive with it). "Do next" and "send now" go at once, still `resume: false`, so they sit in OpenCode's inbox until the session runs. *Alternative:* `resume: true` for "do next", which would start the agent on its own.

3. **The panel and sidebar read and write the session file directly; no plugin RPC.** Same file and lock as the tmux pane, so there is one path for edits whichever surface made them. *Catch:* a TUI attached to a remote server (another machine) would not see the server's file. *Alternative:* an `Rpc.define` contract served by the server part.

4. **Tracker model default: small models, known-reliable families first (Claude Haiku, Gemini Flash, GPT mini, DeepSeek Flash), the session's provider first, then by price; free gateway models skipped.** Live: the cheapest pick, `opencode-go/hy4-flash`, took 3 to 40 s and once hung; free models refuse `generate.text` ("Free models work in OpenCode"). With your config this resolves to `opencode-go/claude-haiku-5-5`. Each try is capped at 20 s, then the next model. *Alternative:* always the session's own model (costly), or core's `anthropicAsk` (needs an Anthropic key; set `command` or `model` to choose).

5. **"New" marks last until your next message or until the panel is focused.** The server cannot see terminal focus, so I used the mod's Rex rule (everything added during a turn you have not replied to). *Alternative:* the TUI reports focus to the server (OpenTUI has focus events), which needs RPC.

6. **Server command is `/task-pane`, the TUI command is `/tasks`.** Both named `tasks` showed twice in the prompt's completion. The TUI's `/tasks` opens the panel and handles everything else itself except `sync`, which calls the server's `/task-pane sync`. *Alternative:* one name, TUI only.

7. **Open key `<leader>k` (`ctrl+x k`).** Core's default `ctrl+x t` is OpenCode's `<leader>t` (terminal toggle / theme list). Settable with the `openKey` option.

8. **`<` and `>` are not bound in the panel** (core's alternates for nest/lift): I could not confirm OpenTUI's binding parser takes shifted punctuation; tab/shift+tab and ⌥→/⌥← do the same.

9. **Edit and add use OpenCode's prompt dialog** (`ui.dialog.prompt`), clear uses its confirm dialog, rather than an inline editor in the row. Simpler and keeps OpenCode's own text editing. *Alternative:* an `<input>` in place, like the tmux pane.

10. **Subagent sessions get no list of their own** (sessions with a `parentID` are skipped). *Alternative:* fold their tool calls into the parent's digest.

11. **Types are declared locally instead of installing `@opencode/plugin`.** Installing it pulls Effect, the OpenCode client/schema packages and, through pnpm's auto-installed peers, Vite and Electron: hundreds of MB with 7 GB free. The declarations in `src/host.ts` and `src/types/opentui-solid.d.ts` are copied from the 2.5.1 / OpenTUI 0.9 `.d.ts` files and cover only what the plugin uses. *Catch:* they will not flag an OpenCode API change. *Alternative:* add `@opencode/plugin` as a dev dependency with `autoInstallPeers: false`.

12. **Token counts are estimated** (4 characters a token): `generate.text` returns only text.

13. **A plugin instance picks up sessions it has not seen** when their file has edits for the agent and its `cwd` is the plugin's directory (after a restart or hot reload, OpenCode reloads the plugin on every source change). Without this, urgent edits to an idle session waited for the next prompt.

## Core changes I'd want

- `edit(s, {op:'next'})` returns the session unchanged when the task is already first among the open ones (the tasks did not move), so "do next" sends nothing. It should still queue its line and set `isPendingUrgent`.
- The structural note lists only the tasks on the list as "the order the user wants them done". Live, the agent stopped work the tracker had not yet added ("your task pane replaced that"). Worth wording it as "open tasks on the list" or adding "keep doing anything not listed".
- `recordTrack` could take an estimated-usage flag (or `null` tokens) for harnesses that report none.
