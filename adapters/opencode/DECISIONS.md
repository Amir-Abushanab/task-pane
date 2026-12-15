# OpenCode adapter: design decisions

Each entry gives what was chosen, why, and the alternative considered.

1. **Edits go to the agent with `delivery: "steer"`.** OpenCode 2.5.1 documents steer as "delivers before the agent's next model call, even mid-work" and queue as "waits until the agent finishes its current work". Edits should reach the agent at its next step, so we use steer. With `resume: false` it never starts a turn. Verified live: a "do next" made mid-turn reached the agent before its next call. Alternatives are `queue` (edits land only after the turn) or `ctx.session.instructions.entry.put` (a standing `<context>` block rather than a one-off note).

2. **Edits made while the agent is idle wait for the next user message.** The `prompt` hook sends them, so they arrive with that message. "Do next" and "send now" go at once, still with `resume: false`, so they sit in OpenCode's inbox until the session runs. The alternative is `resume: true` for "do next", which would start the agent on its own.

3. **The panel and sidebar read and write the session file directly, without plugin RPC.** They use the same file and lock as the terminal pane, so all edits take one path whichever surface made them. A TUI attached to a server on another machine would not see the server's file. The alternative is an `Rpc.define` contract served by the server part.

4. **Tracker model default.** Small models from known-reliable families come first (Claude Haiku, Gemini Flash, GPT mini, DeepSeek Flash), the session's provider before others, then by price. Free gateway models are skipped. In testing, the cheapest pick, `opencode-go/hy4-flash`, took 3 to 40 s and once hung. Free models refuse `generate.text` ("Free models work in OpenCode"). Each try is capped at 20 s, then the next model is tried. Alternatives are the session's own model (costly) or core's `anthropicAsk` (needs an Anthropic key). Set `command` or `model` to choose.

5. **"New" marks last until the next user message or until the panel is focused.** The server can't see terminal focus, so this uses the Claude Code mod's Rex rule: everything added during a turn the user hasn't replied to. The alternative is for the TUI to report focus to the server (OpenTUI has focus events), which needs RPC.

6. **The server command is `/task-pane` and the TUI command is `/tasks`.** With both named `tasks`, the command showed twice in the prompt's completion. The TUI's `/tasks` opens the panel and handles everything except `sync`, which calls the server's `/task-pane sync`. The alternative is one name, TUI only.

7. **The open key is `<leader>k` (`ctrl+x k`).** Core's default `ctrl+x t` is OpenCode's `<leader>t` (terminal toggle and theme list). It can be changed with the `openKey` option.

8. **`<` and `>` are not bound in the panel.** They are core's alternate keys for nest and lift, but it isn't confirmed that OpenTUI's binding parser accepts shifted punctuation. Tab/shift+tab and ⌥→/⌥← do the same.

9. **Edit and add use OpenCode's prompt dialog** (`ui.dialog.prompt`), and clear uses its confirm dialog. This is simpler than an inline editor and keeps OpenCode's own text editing. The alternative is an `<input>` in the row, like the terminal pane.

10. **Subagent sessions get no list of their own.** Sessions with a `parentID` are skipped. The alternative is to fold their tool calls into the parent's digest.

11. **Types are declared locally instead of installing `@opencode/plugin`.** Installing it pulls in Effect, the OpenCode client and schema packages and, through pnpm's auto-installed peers, Vite and Electron, which add up to hundreds of MB. The declarations in `src/host.ts` and `src/types/opentui-solid.d.ts` are copied from the OpenCode 2.5.1 and OpenTUI 0.9 `.d.ts` files and cover only what the plugin uses. They won't flag an OpenCode API change. The alternative is to add `@opencode/plugin` as a dev dependency with `autoInstallPeers: false`.

12. **Token counts are estimated** at 4 characters per token, because `generate.text` returns only text.

13. **A plugin instance picks up sessions it hasn't seen** when their file has edits for the agent and its `cwd` is the plugin's directory. This covers restarts and hot reloads (OpenCode reloads the plugin on every source change). Without it, urgent edits to an idle session waited for the next prompt.

## Possible core changes

- `recordTrack` could take an estimated-usage flag (or `null` tokens) for harnesses that report no usage.

Already in core: "do next" on a task that is already first still queues its line and sets `isPendingUrgent`, and the note's open-task list says that unlisted work still counts.
