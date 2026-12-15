<p align="center"><img src="assets/icon.svg" width="96" alt=""></p>

<h1 align="center">task-pane</h1>

<p align="center">See your coding agent's to-do list in a side pane, and change it while the agent works.</p>

---

- **Nothing to set up in the agent.** A small, cheap model reads the conversation and keeps the list. The agent doesn't spend tool calls or context on it.
- **You stay in charge.** Reorder, nest, check off, edit, add or delete tasks. The agent hears about your changes at its next step.
- **Works across agents.** Claude Code, Codex, OpenCode, pi and Antigravity. A list can move from one agent to another with `take` and `give`.

## Install

You need Node 23.6 or later and pnpm. Clone the repo, then run `pnpm install` in it. Then add task-pane to your agent:

| Agent | How |
| --- | --- |
| Claude Code | `/plugin install task-pane --marketplace Amir-Abushanab/task-pane` |
| Codex | `node adapters/codex/src/cli.ts install --apply`, then pick **Trust all** for the hooks when Codex starts |
| OpenCode | Add `"plugins": ["/path/to/task-pane/adapters/opencode"]` to your `opencode.jsonc` |
| pi | `pi -e /path/to/task-pane/adapters/pi` |
| Antigravity | `node adapters/antigravity/src/cli.ts build-plugin`, then `agy plugin install ~/.task-pane/antigravity/plugin/task-pane` |

To use task-pane from any terminal, put the command on your PATH: `ln -s "$PWD/packages/tui/bin/task-pane" ~/.local/bin/`. Then `task-pane open` shows the list in a tmux or Rex split, for any agent. Press `?` there to see every key.

## Moving work between agents

To continue in another agent, take the list over from there: `/tasks take codex` in OpenCode or pi, `/taskpane take` in Claude Code, `!task-pane take claude` in Codex. Or press `H` in any pane. The new agent gets the list and a short summary of where things stand.

## More

- [The full guide](docs/guide.md): all the keys, the handoff details, how the repo is laid out
- Each agent's README in [`adapters/`](adapters)
- [DECISIONS.md](DECISIONS.md): the design calls and why

`pnpm check` runs the lint, the type checks and the tests.
