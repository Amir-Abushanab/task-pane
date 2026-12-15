#!/bin/sh
# The Claude Code mod can't import from outside its folder once installed, so it
# carries a copy of the core's list logic. Run after changing packages/core/src/tasks.ts.
# With --check, only reports whether the copy is out of date (for CI).
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
copy() { sed "s#from './types.ts'#from '../types'#" "$root/packages/core/src/tasks.ts"; }
out="$root/adapters/claude-code/hooks/tree.ts"
if [ "$1" = "--check" ]; then
  copy | cmp -s - "$out" || { echo "adapters/claude-code/hooks/tree.ts is out of date: run pnpm sync:claude-code" >&2; exit 1; }
  exit 0
fi
copy > "$out"
echo "synced core tasks.ts -> adapters/claude-code/hooks/tree.ts"
