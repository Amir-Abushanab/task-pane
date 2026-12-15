<p align="center"><img src="assets/icon.svg" width="96" alt=""></p>

<h1 align="center">task-pane</h1>

<p align="center">A live, editable task list for your coding agent, in a pane beside it.</p>

<p align="center">
  <img src="assets/agents/claude-code.svg" width="44" alt="Claude Code" title="Claude Code">&nbsp;
  <img src="assets/agents/codex.svg" width="44" alt="Codex" title="Codex">&nbsp;
  <img src="assets/agents/opencode.svg" width="44" alt="OpenCode" title="OpenCode">&nbsp;
  <img src="assets/agents/pi.svg" width="44" alt="pi" title="pi">&nbsp;
  <img src="assets/agents/antigravity.svg" width="44" alt="Antigravity" title="Antigravity">
</p>

---

Built-in to-do tools like Claude Code's TodoWrite and Codex's `update_plan` cost the agent tool calls and context, go stale when it forgets to update them, and you can only watch them. task-pane keeps the list outside the agent and lets you change it, so you can steer the work by editing the plan instead of typing corrections.

A small, cheap model reads the conversation and keeps the task list up to date. The agent makes no extra tool calls for it, and nothing is added to its context. You can reorder, nest, check off, edit, add and delete tasks, and the agent gets a short summary of your changes before its next step.

## Install

You need Node 23.6+ and pnpm. Clone the repo and run `pnpm install`, then set up your agent:

| Agent | Setup |
| --- | --- |
| Claude Code | `/plugin install task-pane --marketplace Amir-Abushanab/task-pane` |
| Codex | `node adapters/codex/src/cli.ts install --apply`, then choose **Trust all** for the hooks the next time Codex starts |
| OpenCode | Add `"plugins": ["/path/to/task-pane/adapters/opencode"]` to `opencode.jsonc` |
| pi | `pi -e /path/to/task-pane/adapters/pi` |
| Antigravity | `node adapters/antigravity/src/cli.ts build-plugin`, then `agy plugin install ~/.task-pane/antigravity/plugin/task-pane` |

There's also a terminal version that works with any of them. Link it onto your PATH with `ln -s "$PWD/packages/tui/bin/task-pane" ~/.local/bin/`, then run `task-pane open` to show the list in a tmux or Rex split. Press `?` in the pane for the key bindings.

## Switching agents

Lists can move between agents working in the same folder. To pick up where another agent left off, run `take` in the new one: `/tasks take codex` in OpenCode or pi, `/taskpane take` in Claude Code, or `!task-pane take claude` in Codex. You can also press `H` in any pane. The new agent gets the remaining tasks and a short summary of the work so far.

## Docs

- [Guide](docs/guide.md): key bindings, moving lists between agents, repo layout
- Setup and options for each agent: [`adapters/`](adapters)
- [Design decisions](DECISIONS.md)

Run `pnpm check` to lint, type-check and test everything.
