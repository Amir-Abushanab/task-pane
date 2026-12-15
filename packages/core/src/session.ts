// The session's list as plain data, and the edits on it. No I/O here: `node.ts`
// keeps it in a file, a plugin may keep it in memory or its harness's storage.
import { applyOp, composeNote, HANDOFF_LINE, handoffNote, handoffTasks, normalize, rows } from './tasks.ts'
import { freshGate, newId, type Gate, type TrackResult } from './tracker.ts'
import type { Op, Row, Task } from './types.ts'

export const FORMAT = 1
const MAX_HISTORY = 30

export type Session = {
  v: typeof FORMAT
  /** Which agent: claude-code, codex, opencode, pi, antigravity, ... */
  harness: string
  /** The harness's own session or thread id. */
  session: string
  cwd: string | null
  title: string | null
  updatedAt: number
  tasks: Task[]
  /** Lines for the agent from the person's edits, not delivered yet. */
  pending: string[]
  isPendingStructural: boolean
  /** Deliver at the first chance, without waiting for more edits ("do next", "send now"). */
  isPendingUrgent: boolean
  /**
   * For undo, newest last: the list before each of the person's edits, and the
   * ids right after it, so tasks the tracker adds later survive an undo.
   */
  history: { before: Task[]; afterIds: string[] | null }[]
  hideDone: boolean
  /** The agent is in a turn, as the adapter last saw it. */
  isWorking: boolean
  /** A list handed over from another agent's session, its note not sent yet. */
  handoff: { from: string; fromSession: string; summary: string | null } | null
  /** This session's list went to another agent's session. */
  handedTo: { harness: string; session: string; at: number } | null
  gate: Gate
  tracker: {
    runs: number
    inTokens: number
    outTokens: number
    lastAt: number | null
    lastError: string | null
    model: string | null
    /** A tracker process holds this until it ends (hook-based adapters). */
    runningSince: number | null
  }
}

export function freshSession(harness: string, session: string, cwd: string | null = null): Session {
  return {
    v: FORMAT,
    harness,
    session,
    cwd,
    title: null,
    updatedAt: Date.now(),
    tasks: [],
    pending: [],
    isPendingStructural: false,
    isPendingUrgent: false,
    history: [],
    hideDone: false,
    isWorking: false,
    handoff: null,
    handedTo: null,
    gate: freshGate(),
    tracker: { runs: 0, inTokens: 0, outTokens: 0, lastAt: null, lastError: null, model: null, runningSince: null },
  }
}

/** Reads a stored session tolerantly: unknown or missing fields take their defaults. */
export function reviveSession(v: unknown, harness: string, session: string): Session {
  const base = freshSession(harness, session)
  if (typeof v !== 'object' || v === null) return base
  const o = v as Partial<Session>
  return {
    ...base,
    ...o,
    v: FORMAT,
    harness,
    session,
    tasks: Array.isArray(o.tasks) ? normalize(o.tasks) : [],
    pending: Array.isArray(o.pending) ? o.pending.filter(x => typeof x === 'string') : [],
    history: Array.isArray(o.history)
      ? (o.history as unknown[])
          .map(h =>
            Array.isArray(h)
              ? { before: normalize(h as Task[]), afterIds: null }
              : typeof h === 'object' && h !== null && Array.isArray((h as { before?: unknown }).before)
                ? {
                    before: normalize((h as { before: Task[] }).before),
                    afterIds: (h as { afterIds?: string[] | null }).afterIds ?? null,
                  }
                : null,
          )
          .filter(h => h !== null)
          .slice(-MAX_HISTORY)
      : [],
    gate: { ...base.gate, ...o.gate },
    tracker: { ...base.tracker, ...o.tracker },
  }
}

/** Applies one of the person's edits: queues its line for the agent, keeps undo history. */
export function edit(s: Session, op: Op, id: () => string = newId): Session {
  if (op.op === 'hideDone') return { ...s, hideDone: !s.hideDone }
  if (op.op === 'send') return s.pending.length ? { ...s, isPendingUrgent: true } : s
  if (op.op === 'copy') return s
  if (op.op === 'undo') {
    const prev = s.history.at(-1)
    if (!prev) return s
    // Tasks added after the edit (by the tracker) stay: under their parent when it is back, else at the end.
    const after = prev.afterIds === null ? null : new Set(prev.afterIds)
    const back = new Set(prev.before.map(t => t.id))
    const later = after === null ? [] : s.tasks.filter(t => !after.has(t.id) && !back.has(t.id))
    const ids = new Set([...back, ...later.map(t => t.id)])
    const kept = later.map(t => (t.parent && !ids.has(t.parent) ? { ...t, parent: null } : t))
    return {
      ...s,
      tasks: normalize([...prev.before, ...kept]),
      history: s.history.slice(0, -1),
      pending: [...s.pending, 'undid their last edit'],
      isPendingStructural: true,
    }
  }
  const r = applyOp(s.tasks, op, id)
  const isSame = JSON.stringify(r.tasks) === JSON.stringify(s.tasks)
  // An unchanged list still tells the agent when the edit asks for something ("do next" on the first task).
  if (isSame && !(r.line && r.isUrgent)) return s
  return {
    ...s,
    tasks: r.tasks,
    history:
      r.line && !isSame
        ? [...s.history, { before: s.tasks, afterIds: r.tasks.map(t => t.id) }].slice(-MAX_HISTORY)
        : s.history,
    pending: r.line ? [...s.pending, r.line] : s.pending,
    isPendingStructural: s.isPendingStructural || (r.line !== undefined && r.isStructural),
    isPendingUrgent: s.isPendingUrgent || r.isUrgent === true,
  }
}

/** Takes the queued edits as one note for the agent, or null when there are none. */
export function takeNote(s: Session): { session: Session; note: string | null } {
  if (!s.pending.length && !s.handoff) return { session: s, note: null }
  const lines = s.pending.filter(l => l !== HANDOFF_LINE)
  const parts: string[] = []
  if (s.handoff) parts.push(handoffNote(s.handoff.from, s.handoff.summary, s.tasks))
  if (lines.length) parts.push(composeNote(lines, s.tasks, s.isPendingStructural && !s.handoff))
  const cleared = { ...s, pending: [], isPendingStructural: false, isPendingUrgent: false, handoff: null }
  return { session: cleared, note: parts.join('\n\n') }
}

/**
 * This session takes over another's list: its tasks join this list (marked as
 * the person's), and the agent is told where the work stands at its next step.
 */
export function receiveHandoff(to: Session, from: Session, summary: string | null, id: () => string = newId): Session {
  return {
    ...to,
    cwd: to.cwd ?? from.cwd,
    tasks: normalize([...to.tasks, ...handoffTasks(from.tasks, id, to.tasks)]),
    handoff: { from: from.harness, fromSession: from.session, summary },
    // Not urgent: an idle agent hears with the next prompt, a working one at its next step.
    pending: [...to.pending.filter(l => l !== HANDOFF_LINE), HANDOFF_LINE],
  }
}

/** Whether a session has work left that another agent could carry on. */
export const hasOpenWork = (s: Session) => s.tasks.some(t => t.status !== 'done')

/** Puts a tracker result into the session. */
export function recordTrack(s: Session, r: TrackResult | { error: string }): Session {
  if ('error' in r)
    return { ...s, tracker: { ...s.tracker, lastError: r.error, lastAt: Date.now(), runningSince: null } }
  return {
    ...s,
    tasks: r.tasks,
    tracker: {
      ...s.tracker,
      runs: s.tracker.runs + 1,
      inTokens: s.tracker.inTokens + r.usage.inTokens,
      outTokens: s.tracker.outTokens + r.usage.outTokens,
      model: r.usage.model ?? s.tracker.model,
      lastAt: Date.now(),
      lastError: r.isUnreadable ? 'the tracker answer could not be read' : null,
      runningSince: null,
    },
  }
}

/** The person has looked: tasks stop being marked new. */
export const seen = (s: Session): Session =>
  s.tasks.some(t => t.isNew) ? { ...s, tasks: s.tasks.map(({ isNew: _, ...t }) => t) } : s

export const visibleRows = (s: Session): Row[] => rows(s.tasks, false, s.hideDone)

/** "3/7" and the task in progress, for a status line. */
export function summary(s: Session): { done: number; total: number; current: string | null; newCount: number } {
  const all = s.tasks
  return {
    done: all.filter(t => t.status === 'done').length,
    total: all.length,
    current: all.find(t => t.status === 'active')?.text ?? all.find(t => t.status === 'pending')?.text ?? null,
    newCount: all.filter(t => t.isNew).length,
  }
}
