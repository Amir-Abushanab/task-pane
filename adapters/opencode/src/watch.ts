// Follows a session file: the tracker, the server part and the tmux pane all
// write it, and the TUI redraws from it.
import * as fs from 'node:fs'
import type { Session } from '@task-pane/core'
import { load, sessionPath } from '@task-pane/core/node'

/**
 * Calls `onChange` with the session now and whenever its file changes
 * (checked every `ms`), null while there is no file. Returns a stop function.
 */
export function watchSession(
  harness: string,
  session: string,
  onChange: (s: Session | null) => void,
  ms = 500,
): () => void {
  const file = sessionPath(harness, session)
  let last = -1
  const check = () => {
    let mtime = 0
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      mtime = 0
    }
    if (mtime === last) return
    last = mtime
    onChange(mtime ? load(harness, session) : null)
  }
  check()
  const timer = setInterval(check, ms)
  timer.unref?.()
  return () => clearInterval(timer)
}
