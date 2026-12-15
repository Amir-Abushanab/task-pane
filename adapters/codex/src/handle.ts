// One Codex hook call: log what happened, step the tracker gate, hand over the
// person's queued edits. Runs in a short-lived process per hook, so it only
// touches files; the model call happens in a detached tracker process.
import { gate, markNew, mergeSync, newId, takeNote, type AgentEvent, type Session } from '@task-pane/core'
import { appendEvent, carryOverNow, update } from '@task-pane/core/node'
import { isPlanTool, planSteps, planToSync } from './plan.ts'
import { claimTracker, codexState, HARNESS, withCodex } from './state.ts'

/** The fields of Codex's hook stdin that this adapter reads (see codex-rs/hooks/schema). */
export type HookPayload = {
  hook_event_name: string
  session_id: string
  turn_id?: string
  cwd?: string
  transcript_path?: string | null
  /** Set when a subagent fires the hook. */
  agent_id?: string
  prompt?: string
  tool_name?: string
  tool_input?: unknown
  tool_response?: unknown
  last_assistant_message?: string | null
  stop_hook_active?: boolean
}

export type HookOutput =
  | { hookSpecificOutput: { hookEventName: 'UserPromptSubmit' | 'PostToolUse'; additionalContext: string } }
  | { decision: 'block'; reason: string }

export type HookDeps = {
  now?: () => number
  /** Starts the detached tracker for this session. */
  startTracker: (session: string) => void
  /** Writes the summary of a list carried over from another agent, in the background. */
  startSummary?: (session: string) => void
}

/** An event in the log, with when it happened so the transcript's lines can be merged in. */
export type LoggedEvent = AgentEvent & { at?: number }

const MAX_FIELD = 1_000

function clip(v: unknown): unknown {
  if (v === undefined || v === null) return undefined
  let s: string
  if (typeof v === 'string') s = v
  else {
    try {
      s = JSON.stringify(v)
    } catch {
      s = String(v)
    }
  }
  return s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}…` : s
}

const isFailed = (r: unknown) => {
  if (typeof r !== 'object' || r === null) return false
  const o = r as Record<string, unknown>
  return (
    o.success === false ||
    o.is_error === true ||
    o.isError === true ||
    (typeof o.exit_code === 'number' && o.exit_code !== 0)
  )
}

const titleOf = (prompt: string) => {
  const line =
    prompt
      .split('\n')
      .find(l => l.trim())
      ?.trim() ?? ''
  return line ? (line.length > 60 ? `${line.slice(0, 59)}…` : line) : null
}

function log(session: string, e: AgentEvent, now: number) {
  const ev: LoggedEvent = { ...e, at: now }
  appendEvent(HARNESS, session, ev)
}

export function handle(p: HookPayload, deps: HookDeps): HookOutput | null {
  const now = (deps.now ?? Date.now)()
  const id = p.session_id
  if (!id) return null
  const isSub = Boolean(p.agent_id)
  const base = (s: Session): Session => {
    let n = s
    if (p.cwd && !isSub && n.cwd !== p.cwd) n = { ...n, cwd: p.cwd }
    if (p.transcript_path && !isSub && codexState(n).transcriptPath !== p.transcript_path)
      n = withCodex(n, { transcriptPath: p.transcript_path })
    return n
  }

  switch (p.hook_event_name) {
    case 'SessionStart': {
      update(HARNESS, id, s => base({ ...s, isWorking: false }))
      // A new session takes over the folder's recent unfinished list (another agent's, or an earlier Codex one).
      if (!isSub && p.cwd && carryOverNow({ harness: HARNESS, session: id }, p.cwd)) deps.startSummary?.(id)
      return null
    }

    case 'UserPromptSubmit': {
      const prompt = p.prompt ?? ''
      if (prompt) log(id, { kind: 'user', text: prompt }, now)
      let note: string | null = null
      update(HARNESS, id, s0 => {
        let s = base(s0)
        if (!isSub) {
          s = { ...s, gate: gate(s.gate, 'turnStart', now).gate, isWorking: true, title: s.title ?? titleOf(prompt) }
          s = withCodex(s, { turnId: p.turn_id ?? null, blockedTurn: null })
          const t = takeNote(s)
          note = t.note
          s = t.session
        }
        return s
      })
      return note ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } } : null
    }

    case 'PostToolUse': {
      const name = p.tool_name ?? 'tool'
      log(
        id,
        {
          kind: 'tool',
          name,
          input: clip(p.tool_input),
          output: clip(p.tool_response),
          isError: isFailed(p.tool_response) || undefined,
        },
        now,
      )
      let note: string | null = null
      let isStart = false
      update(HARNESS, id, s0 => {
        let s = base(s0)
        if (isPlanTool(name)) {
          const steps = planSteps(p.tool_input)
          if (steps?.length)
            s = { ...s, tasks: markNew(s.tasks, mergeSync(s.tasks, planToSync(s.tasks, steps), newId), true) }
        }
        const g = gate(s.gate, 'tool', now)
        s = { ...s, gate: g.gate, isWorking: isSub ? s.isWorking : true }
        if (g.isDue) ({ session: s, isStart } = claimTracker(s, now))
        if (!isSub) ({ session: s, note } = takeNote(s))
        return s
      })
      if (isStart) deps.startTracker(id)
      return note ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } } : null
    }

    case 'Stop': {
      const reply = p.last_assistant_message ?? ''
      if (reply && !isSub) log(id, { kind: 'agent', text: reply }, now)
      let block: string | null = null
      let isStart = false
      update(HARNESS, id, s0 => {
        let s = base(s0)
        if (isSub) return s
        const st = codexState(s)
        const turn = p.turn_id ?? st.turnId
        // The person edited the list during the turn: keep the agent going once
        // with their note rather than letting it stop on a stale plan.
        if (s.pending.length && !p.stop_hook_active && (turn === null || st.blockedTurn !== turn)) {
          const t = takeNote(s)
          block = t.note
          return withCodex(t.session, { blockedTurn: turn })
        }
        const g = gate(s.gate, 'turnEnd', now, { reply })
        s = { ...s, gate: g.gate, isWorking: false }
        if (g.isDue) {
          s = withCodex(s, { finalReply: reply || null })
          ;({ session: s, isStart } = claimTracker(s, now))
        }
        return s
      })
      if (isStart) deps.startTracker(id)
      return block ? { decision: 'block', reason: block } : null
    }

    case 'SessionEnd': {
      update(HARNESS, id, s => (s.isWorking ? { ...s, isWorking: false } : s))
      return null
    }

    default:
      return null
  }
}
