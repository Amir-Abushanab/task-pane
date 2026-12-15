// What every task-pane hook runs: Codex's hook JSON on stdin, our answer
// (if any) on stdout. Always exits 0: Codex reads exit code 2 as "block", and a
// broken task pane must never stop the agent.
import * as fs from 'node:fs'
import { GUARD_ENV } from './state.ts'
import { handle, type HookPayload } from './handle.ts'
import { startSummary, startTracker } from './spawn.ts'

function main() {
  // The tracker's own `codex exec` run: nothing to track there.
  if (process.env[GUARD_ENV]) return
  let payload: HookPayload
  try {
    payload = JSON.parse(fs.readFileSync(0, 'utf8')) as HookPayload
  } catch {
    return
  }
  try {
    const out = handle(payload, { startTracker, startSummary })
    if (out) process.stdout.write(JSON.stringify(out))
  } catch (e) {
    process.stderr.write(`task-pane: ${e instanceof Error ? e.message : String(e)}\n`)
  }
}

main()
process.exitCode = 0
