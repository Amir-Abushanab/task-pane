// The plugin's hooks: one fast command for every event. Each run reads the
// payload, records what happened in the session's event log, runs the shared
// gate, starts a detached tracker when one is due, and, before the main
// agent's next model call, hands it the person's queued edits as one note.
// Everything fails open: any error prints `{}`.
import { freshGate, gate, takeNote, type AgentEvent, type Session } from '@task-pane/core'
import { appendEvent, carryOverNow, update } from '@task-pane/core/node'
import { TRACKER_ENV } from './ask.ts'
import { readTranscript } from './transcript.ts'

export const HARNESS = 'antigravity'

/** A tracker that has not finished after this long is taken for dead. */
export const TRACKER_STALE_MS = 3 * 60_000

export type HookPayload = {
  hookEventName?: string
  conversationId?: string
  rootConversationId?: string
  transcriptPath?: string
  artifactDirectoryPath?: string
  workspacePaths?: string[]
  cwd?: string
  lastUserInput?: string
  modelName?: string
  invocationNum?: number
  initialNumSteps?: number
  toolCall?: { id?: string; name?: string; args?: unknown }
  stepIdx?: number
  result?: string
  error?: string
  executionNum?: number
  terminationReason?: string
  fullyIdle?: boolean
  continuationActive?: boolean
}

export type HookOutput = {
  injectSteps?: ({ systemMessage: { systemMessage: string } } | { userMessage: string })[]
}

export type TrackRequest = {
  session: string
  transcriptPath: string | null
  isTurnEnd: boolean
  /** Only write the summary of a list carried over from another agent. */
  isSummary?: boolean
}

export type HookDeps = {
  now?: () => number
  /** Starts the tracker in the background. */
  spawnTracker: (r: TrackRequest) => void
  env?: NodeJS.ProcessEnv
}

/** How the note reaches the agent: `system` (default) or `user` (TASK_PANE_AGY_NOTE_AS=user). */
export function noteStep(
  note: string,
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<HookOutput['injectSteps']>[number] {
  return env.TASK_PANE_AGY_NOTE_AS === 'user' ? { userMessage: note } : { systemMessage: { systemMessage: note } }
}

const MAX_OUT = 1_000
const clip = (v: unknown) => {
  const s = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v)
  return s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}…` : s
}

/** Starts a tracker run if the gate says so and none is running. Call inside `update`. */
function maybeTrack(
  s: Session,
  ev: 'tool' | 'turnEnd',
  now: number,
  req: Omit<TrackRequest, 'isTurnEnd'>,
  out: { start?: TrackRequest },
  reply?: string | null,
): Session {
  const g = gate(s.gate ?? freshGate(), ev, now, { reply })
  let next: Session = { ...s, gate: g.gate }
  const running = s.tracker.runningSince
  const isBusy = running !== null && now - running < TRACKER_STALE_MS
  if (g.isDue && !isBusy) {
    next = { ...next, tracker: { ...next.tracker, runningSince: now } }
    out.start = { ...req, isTurnEnd: ev === 'turnEnd' }
  }
  return next
}

export function handleHook(p: HookPayload, deps: HookDeps): HookOutput {
  const env = deps.env ?? process.env
  if (env[TRACKER_ENV]) return {}
  const now = (deps.now ?? Date.now)()
  const ev = p.hookEventName
  const own = p.conversationId
  if (!own || !ev) return {}
  // A subagent's work belongs to its root conversation's list; notes go to the root agent only.
  const id = p.rootConversationId || own
  const isRoot = id === own
  // The root's transcript sits next to the subagent's, under the root's id.
  const transcriptPath = p.transcriptPath ? (isRoot ? p.transcriptPath : p.transcriptPath.split(own).join(id)) : null
  const cwd = p.cwd ?? p.workspacePaths?.[0] ?? null
  const start: { start?: TrackRequest } = {}
  let out: HookOutput = {}

  if (ev === 'SessionStart') {
    update(HARNESS, id, s => ({ ...s, cwd: s.cwd ?? cwd }))
    // A new conversation takes over the folder's recent unfinished list; its summary is written in the background.
    if (isRoot && cwd && carryOverNow({ harness: HARNESS, session: id }, cwd))
      start.start = { session: id, transcriptPath: null, isTurnEnd: false, isSummary: true }
  } else if (ev === 'PreInvocation') {
    if (!isRoot) return {}
    const isTurnStart = p.invocationNum === 0
    const input = p.lastUserInput?.trim()
    if (isTurnStart && input) appendEvent(HARNESS, id, { kind: 'user', text: input })
    let note: string | null = null
    update(HARNESS, id, s0 => {
      let s: Session = {
        ...s0,
        cwd: s0.cwd ?? cwd,
        title: s0.title ?? (input ? input.replace(/\s+/g, ' ').slice(0, 80) : null),
        isWorking: true,
      }
      if (isTurnStart) s = { ...s, gate: gate(s.gate, 'turnStart', now).gate }
      const t = takeNote(s)
      note = t.note
      return t.session
    })
    if (note) out = { injectSteps: [noteStep(note, env)] }
  } else if (ev === 'PostToolUse') {
    const name = p.toolCall?.name ?? 'tool'
    if (name === 'finish') return {}
    const e: AgentEvent = {
      kind: 'tool',
      name,
      input: p.toolCall?.args,
      output: clip(p.error || p.result),
      ...(p.error ? { isError: true } : {}),
    }
    appendEvent(HARNESS, id, e)
    update(HARNESS, id, s => maybeTrack(s, 'tool', now, { session: id, transcriptPath }, start))
  } else if (ev === 'Stop') {
    if (!isRoot) return {}
    const reply = readTranscript(transcriptPath).finalReply
    if (reply) appendEvent(HARNESS, id, { kind: 'agent', text: reply.slice(0, 4000) })
    update(HARNESS, id, s => {
      const next = maybeTrack(s, 'turnEnd', now, { session: id, transcriptPath }, start, reply)
      return { ...next, isWorking: p.fullyIdle === false }
    })
  }
  if (start.start) deps.spawnTracker(start.start)
  return out
}
