// What the Codex adapter keeps beside the shared session fields. It rides in the
// same session file under `codex`: core's reviveSession keeps unknown keys, so
// the pane and other writers carry it through untouched.
import type { Session } from '@task-pane/core'

export const HARNESS = 'codex'

/** Set in the tracker's own `codex exec`: our hooks do nothing there. */
export const GUARD_ENV = 'TASK_PANE_TRACKER'

export type CodexState = {
  /** The turn the hooks last saw start. */
  turnId: string | null
  /** The turn whose Stop already held the agent back once to hand over a note. */
  blockedTurn: string | null
  /** The agent's final reply from the last Stop, for the tracker run it started. */
  finalReply: string | null
  /** A tracker run was due while one was running: run again when it ends. */
  isRerunWanted: boolean
  /** The rollout file from the hook payloads, read for the agent's own words. */
  transcriptPath: string | null
}

const fresh = (): CodexState => ({
  turnId: null,
  blockedTurn: null,
  finalReply: null,
  isRerunWanted: false,
  transcriptPath: null,
})

type WithCodex = Session & { codex?: Partial<CodexState> }

export const codexState = (s: Session): CodexState => ({ ...fresh(), ...(s as WithCodex).codex })

export const withCodex = (s: Session, patch: Partial<CodexState>): Session =>
  ({ ...s, codex: { ...codexState(s), ...patch } }) as WithCodex

/** A tracker run that has not cleared its claim after this long is taken to have died. */
const STALE_TRACKER_MS = 180_000

/**
 * Claims the tracker for a new run. Returns whether to start a process: when
 * one is already running, asks it to run once more when it ends instead.
 */
export function claimTracker(s: Session, now: number): { session: Session; isStart: boolean } {
  const since = s.tracker.runningSince
  if (since !== null && now - since < STALE_TRACKER_MS)
    return { session: withCodex(s, { isRerunWanted: true }), isStart: false }
  return { session: { ...s, tracker: { ...s.tracker, runningSince: now } }, isStart: true }
}
