// Starts a tracker run in a detached process, so the hook that found it due
// can return at once. Kept apart from tracker.ts so hooks don't load the
// tracker's code on every call.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { home } from '@task-pane/core/node'

// tracker.ts in the repo, tracker.js in the npm package.
const TRACKER = path.join(import.meta.dirname, `tracker${path.extname(import.meta.filename)}`)

/** Runs `tracker.ts <session>` detached; its output goes to ~/.task-pane/logs/codex-tracker.log. */
export function startTracker(session: string, args: string[] = [session]) {
  const dir = path.join(home(), 'logs')
  let out: number | 'ignore' = 'ignore'
  try {
    fs.mkdirSync(dir, { recursive: true })
    out = fs.openSync(path.join(dir, 'codex-tracker.log'), 'a')
  } catch {
    // No log then.
  }
  const p = spawn(process.execPath, ['--no-warnings', TRACKER, ...args], {
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  })
  p.unref()
  if (typeof out === 'number') fs.closeSync(out)
}

/** Writes a carried-over list's summary in the background (`tracker.ts --summary <session>`). */
export const startSummary = (session: string) => startTracker(session, ['--summary', session])
