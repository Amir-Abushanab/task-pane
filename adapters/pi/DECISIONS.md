# pi adapter: design decisions

Each entry gives what was chosen, why, and the alternative considered.

1. **Edits reach the agent as step-boundary drafts, not through `sendMessage(..., {deliverAs: "steer"})`.** At `turn_end` and `agent_before_settle`, the queued edits go out as one hidden `custom_message` draft (`customType: "tasklist-edit"`). While idle, they go with the next prompt through `before_agent_start`. A steer would arrive at the same point, after the current tool calls and before the next model call. A boundary, though, gathers every edit since the last one into exactly one note with no debounce timer, and nothing has to be retracted or merged. The note also persists in the same atomic proposal as the list snapshot. The alternative, from the original design, was debounced steer messages plus a `context` hook that drops superseded ones. Steer is still used for `s` ("send now") pressed while pi is idle: that path calls `sendMessage` with `triggerTurn`.

2. **No debounce by default** (`editSettleMs: 0`, configurable). In testing, a 1.5 s settle window pushed an edit past the agent's last tool step, so the edit waited for the next prompt. A boundary already batches edits. Without the window, the worst case is a burst of reorders split into two notes, and the second note carries the whole open list anyway. The alternative is a 1.5 s window (`editSettleMs: 1500`).

3. **Urgent edits at the agent's final step wake it** (`continue: true`). Non-urgent ones wait for the next user message. "Do next" means switch now. A check-off or a reword doesn't justify an extra model call. Alternatives are never waking it or always waking it. When pi is fully idle, the terminal pane's urgent flag does not start a turn. Only `s` in the overlay does, so a background process never starts agent turns.

4. **No `context` hook rewriting old notes.** There is one note per boundary, so nothing needs superseding. Dropping old notes would also change the conversation prefix and break prompt caching. The alternative is to drop notes superseded by a later structural note, whose open list repeats theirs.

5. **When the tracker runs.** `turnStart` is the user's prompt (`before_agent_start`, messageType `user`). `tool` is `tool_execution_end` of top-level calls. `turnEnd` is `agent_settled`, with the last assistant text as the final reply. `agent_end` and `turn_end` fire several times per prompt (retries, steps), but core's "turn" runs from prompt to final reply, as in Claude Code. The alternative is `agent_end`, which fires again on auto-retry and compaction retries.

6. **The tracker uses the newest cheap tier of the current provider, never pricier than the session's model.** The order is haiku, then flash/flash-lite, then mini/nano, then lite/small. Preview, deep-research and similar ids are skipped. pi has no release dates, so "newest" is a descending numeric sort of the id. If nothing fits, it uses the current model. Override with `TASK_PANE_PI_MODEL` or `--task-pane-model`. This uses the existing login, is cheap and needs no config. The alternative is the cheapest model by catalog price, which can pick old or retired models (claude-3-haiku) or another provider the user has a key for.

7. **The tracker's spend shows in pi's cost.** It is recorded with `pi.appendUsage({kind: "task-pane"})` while idle, summed per model, so pi's totals are accurate. The alternative is to leave it out of pi's accounting. It is still in the session file's `tracker` counters.

8. **Which list a session gets.**
   - **Resume:** the session file, which is the newest copy and includes the terminal pane's edits.
   - **Fork, or a session whose file is gone:** the last `task-pane` snapshot entry on the branch.
   - **`/tree`:** the target branch's snapshot, with queued edits dropped, since they were about the other branch.

   Snapshots are written as boundary drafts during a run, and with `pi.appendEntry` only while idle (1.5 s after a change), so nothing is appended mid-stream. The alternative is to store the list only in the shared file, which would make branching wrong.

9. **The session file is created lazily**, at the first prompt or when a fork brings a list. Otherwise `task-pane list` would fill with empty pi sessions.

10. **"New" (bold) marks.** pi exposes no terminal focus, so the tracker treats the user as away unless the overlay has focus. Marks clear when the user sends a message or focuses the list. This is core's "since your last message" rule.

11. **The overlay is `top-right`, 30% wide (at least 34 columns), at most 80% of the height, and non-capturing.** It shows only when there is a list or a sync is running. Below 100 columns it gives way to a compact widget above the editor, but focusing still opens it. The newest chat output is near the bottom, by the editor, so the top covers older text. Alternatives are `right-center`, as first planned, or the widget only.

12. **The shortcut is `alt+t`.** pi binds `ctrl+t`, and a single `registerShortcut` key can't be core's `ctrl+x t` chord. On a Mac, `alt` needs Option-as-Meta, so `/tasks focus` and `TASK_PANE_PI_KEY` are the fallbacks.

13. **No `events.jsonl`.** pi gives the extension every message in process, and the branch rebuilds the log, so core's `appendEvent` file isn't used.

14. **Copy (`c`)** uses `pbcopy`, `wl-copy` or `xclip`. pi-tui's native clipboard helper has `setText` only as an optional method.

15. **The root `pnpm-workspace.yaml` has `allowBuilds: protobufjs: false`.** pi pulls in protobufjs. Without the entry, pnpm 12 exits with an error on every install. Its postinstall isn't needed.

16. **pi 1.10.0 is pinned as a devDependency**, along with pi-tui and pi-ai, for types, tests and live runs. At runtime, pi provides these modules itself.
