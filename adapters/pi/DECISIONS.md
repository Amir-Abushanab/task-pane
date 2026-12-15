# pi adapter: decisions to review

Made overnight, without you. Each: what, chosen, why, alternative.

1. **How edits reach the agent: step-boundary drafts, not `sendMessage(..., {deliverAs: "steer"})`.**
   *Chosen:* at `turn_end` and `agent_before_settle`, the queued edits go out as one hidden `custom_message` draft (`customType: "tasklist-edit"`). While idle, they go with the next prompt through `before_agent_start`.
   *Why:* a steer arrives at that same point, after the current tool calls and before the next model call. But a boundary gathers every edit since the last one into exactly one note, with no debounce timer, and nothing ever has to be retracted or merged. It also persists in the same atomic proposal as the list snapshot.
   *Alternative:* the brief's design: debounced steer messages, plus a `context` hook that drops superseded ones. It's kept only for `s` ("send now") pressed while pi is idle: that path calls `sendMessage` with `triggerTurn`.

2. **No debounce by default (`editSettleMs: 0`, still configurable).**
   *Why:* in the live run, a 1.5 s settle window pushed an edit past the agent's last tool step, so the edit waited for the next prompt. A boundary already batches edits. The worst case without the window is a burst of reorders split into two notes, and the second note carries the whole open list anyway.
   *Alternative:* 1.5 s as briefed (pass `editSettleMs: 1500`).

3. **Urgent edits at the agent's final step wake it (`continue: true`). Non-urgent ones wait for your next message.**
   *Why:* "do next" means "switch now"; a check-off or a reword doesn't justify an extra model call.
   *Alternative:* never wake it, or always wake it. The tmux pane's urgent flag while pi is fully idle does **not** start a turn; only `s` in the overlay does. I didn't want a background process to start agent turns.

4. **No `context` hook rewriting old notes.**
   *Why:* there's one note per boundary, so there's nothing to supersede. Dropping old notes would also change the conversation prefix and break prompt caching.
   *Alternative:* drop notes superseded by a later structural note (whose open list repeats theirs).

5. **When the tracker runs (gate mapping).**
   *Chosen:* `turnStart` = your prompt (`before_agent_start`, messageType `user`); `tool` = `tool_execution_end` of top-level calls; `turnEnd` = `agent_settled`, with the last assistant text as the final reply.
   *Why:* `agent_end` and `turn_end` fire several times per prompt (retries, steps), but core's "turn" means prompt to final reply, as in Claude Code.
   *Alternative:* `agent_end`. It fires again on auto-retry and compaction retries.

6. **Tracker model: the newest cheap tier of your current provider, never pricier than your model.**
   *Order:* haiku, then flash/flash-lite, then mini/nano, then lite/small. Preview, deep-research and similar ids are skipped. "Newest" is a numeric sort of the id, descending, since pi has no release dates. If none fits, it uses your current model. Override with `TASK_PANE_PI_MODEL` or `--task-pane-model`.
   *Why:* it uses the login you already have, it's cheap, and it needs no config.
   *Alternative:* the cheapest model by catalog price. That can pick old or retired models (claude-3-haiku), or another provider you have a key for.

7. **The tracker's spend shows in pi's cost.** It's recorded with `pi.appendUsage({kind: "task-pane"})` while idle, summed per model.
   *Why:* honest totals.
   *Alternative:* leave it out of pi's accounting. It's still in the session file's `tracker` counters.

8. **Which list a session gets.**
   - **Resume:** the session file, the newest copy, which includes the tmux pane's edits.
   - **Fork, or a session whose file is gone:** the last `task-pane` snapshot entry on the branch.
   - **`/tree`:** the target branch's snapshot, with queued edits dropped (they were about the other branch).

   Snapshots are written as boundary drafts during a run, and with `pi.appendEntry` only while idle (1.5 s after a change), so nothing is appended mid-stream.
   *Alternative:* store the list only in the shared file. Branching would then be wrong.

9. **The session file is created lazily**, at your first prompt or when a fork brings a list. `task-pane list` would otherwise fill with empty pi sessions.

10. **"New" (bold) marks.** pi exposes no terminal focus, so the tracker treats you as away unless the overlay has focus. Marks clear when you send a message or focus the list. That's core's "since your last message" rule.

11. **Overlay placement: `top-right`, 30% wide (at least 34 columns), at most 80% of the height, non-capturing.**
    It shows only when there's a list or a sync is running. Below 100 columns it gives way to a compact widget above the editor, but focusing still opens it.
    *Why top-right rather than the briefed `right-center`:* the newest chat output is near the bottom, by the editor, so the top covers older text.
    *Alternative:* `right-center`, or the widget only.

12. **Shortcut `alt+t`.** pi binds `ctrl+t`, and a single `registerShortcut` key can't be the core's `ctrl+x t` chord. On a Mac, `alt` needs Option-as-Meta, so `/tasks focus` and `TASK_PANE_PI_KEY` are the fallbacks.

13. **No `events.jsonl`.** pi gives the extension every message in process, and the branch rebuilds the log, so core's `appendEvent` file isn't used.

14. **Copy (`c`)** uses `pbcopy`, `wl-copy` or `xclip`. pi-tui's native clipboard helper has `setText` only as an optional method.

15. **The root `pnpm-workspace.yaml` got `allowBuilds: protobufjs: false`.** pi pulls protobufjs in. Without the entry, pnpm 12 exits with an error on every install. Its postinstall isn't needed.

16. **pi 1.10.0 is pinned as a devDependency**, along with pi-tui and pi-ai, for types, tests and the live run. In use, pi provides these modules itself.
