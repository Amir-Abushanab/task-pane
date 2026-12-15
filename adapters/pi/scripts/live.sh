#!/usr/bin/env bash
# Runs pi from node_modules with this extension and a scripted (faux) provider,
# in a sandbox: its own HOME, pi config dir, session dir and TASK_PANE_HOME.
# Never touches ~/.pi or ~/.task-pane. Usage: scripts/live.sh [sandbox-dir] [pi args...]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
sandbox="${1:-${TMPDIR:-/tmp}/task-pane-pi-live}"; shift || true
mkdir -p "$sandbox"/{home,agent,sessions,task-pane,work}
cd "$sandbox/work"
exec env HOME="$sandbox/home" PI_CODING_AGENT_DIR="$sandbox/agent" PI_CODING_AGENT_SESSION_DIR="$sandbox/sessions" \
  TASK_PANE_HOME="$sandbox/task-pane" PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 \
  node "$here/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" \
  --model faux/faux-large -e "$here" -e "$here/test/live/faux.ts" --no-context-files --no-skills --no-prompt-templates "$@"
