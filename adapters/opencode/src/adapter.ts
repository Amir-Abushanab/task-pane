// The OpenCode adapter's logic, apart from OpenCode itself: what it does on a
// prompt, a tool call, a reply and the end of a turn; when it runs the
// tracker; how the person's edits reach the agent. `server.ts` wires it to
// the plugin context; the tests drive it with a fake host.
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  digestEvents,
  edit,
  gate,
  mergeTracked,
  parseSync,
  recordTrack,
  seen,
  syncPrompt,
  takeNote,
  toMarkdown,
  type AgentEvent,
  type Ask,
  type Gate,
  type Session,
} from '@task-pane/core'
import { carryOverNow, fillSummary, giveList, load, sessionPath, takeList, update } from '@task-pane/core/node'
import type { ModelInfo, ModelRef, SessionInfo, SyntheticInput } from './host.ts'
import { messageEvents } from './map.ts'
import { candidates, refLabel } from './model.ts'

export const HARNESS = 'opencode'

/** What the adapter needs from OpenCode. */
export type Host = {
  synthetic(input: SyntheticInput): Promise<unknown>
  generate(input: { prompt: string; model: ModelRef }): Promise<{ text: string }>
  models(): Promise<ModelInfo[]>
  defaultModel(): Promise<ModelRef | null>
  session(id: string): Promise<SessionInfo | null>
  /** The session's stored messages, to catch up on one seen mid-way. */
  context?(id: string): Promise<readonly unknown[]>
  log?(msg: string): void
}

export type Options = {
  harness?: string
  cwd?: string | null
  /** "provider/model": the tracker's model. Default: a cheap model picked from the session's provider. */
  model?: ModelRef | null
  /** Ask through this instead of OpenCode (a shell command or the Anthropic API, from core). */
  ask?: Ask | null
  /** The tracker rule (core's `gate`). */
  every?: number
  gapMs?: number
  /** Edits wait this long for more before going to a working agent. */
  debounceMs?: number
  /** How often the session file is checked for the pane's edits. */
  pollMs?: number
  /** How long one tracker call may take before the next model is tried. */
  askTimeoutMs?: number
  /** Tool and text events kept per session for the digest. */
  maxEvents?: number
  now?: () => number
}

type Live = {
  isRoot: boolean | null
  /** The summary of a list just carried over from another agent, being written. */
  handoffSummary?: Promise<unknown> | null
  events: AgentEvent[]
  lastReply: string | null
  isWorking: boolean
  /** The tracker call in flight, and whether another is due once it ends. */
  running: Promise<void> | null
  again: { finalReply?: string } | null
  mtime: number
  pendingSig: string
  pendingSince: number
  delivering: boolean
  model: ModelRef | null
}

const realpath = (p: string) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>(r => setTimeout(() => r('timeout'), ms).unref?.())])

export function createAdapter(host: Host, opt: Options = {}) {
  const harness = opt.harness ?? HARNESS
  const now = opt.now ?? Date.now
  const debounceMs = opt.debounceMs ?? 1500
  const maxEvents = opt.maxEvents ?? 200
  const live = new Map<string, Live>()
  /** The tracker models that answered or failed, shared by every session. */
  let modelOrder: ModelRef[] | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  const log = (m: string) => host.log?.(m)
  const upd = (sid: string, fn: (s: Session) => Session) => update(harness, sid, fn)

  const state = (sid: string): Live => {
    let l = live.get(sid)
    if (!l) {
      l = {
        isRoot: null,
        events: [],
        lastReply: null,
        isWorking: false,
        running: null,
        again: null,
        mtime: 0,
        pendingSig: '',
        pendingSince: 0,
        delivering: false,
        model: null,
      }
      live.set(sid, l)
    }
    return l
  }

  /** A session the adapter keeps a list for: top-level only, not a subagent's. */
  async function track(sid: string): Promise<Live | null> {
    const l = state(sid)
    if (l.isRoot === null) {
      let info: SessionInfo | null = null
      try {
        info = await host.session(sid)
      } catch (e) {
        log(`session ${sid}: ${String(e)}`)
      }
      l.isRoot = !info?.parentID
      l.model = info?.model ?? null
      if (l.isRoot && host.context) {
        try {
          const seen = messageEvents(await host.context(sid))
          l.events.unshift(...seen.slice(-maxEvents))
          l.lastReply = seen.findLast(e => e.kind === 'agent')?.text ?? null
          if (seen.length) log(`caught up on ${sid}: ${seen.length} events`)
        } catch (e) {
          log(`context ${sid}: ${String(e)}`)
        }
      }
      // A tracker that was running when OpenCode last stopped never finished.
      if (l.isRoot)
        upd(sid, s => ({
          ...s,
          cwd: s.cwd ?? opt.cwd ?? null,
          title: s.title ?? info?.title ?? null,
          tracker: s.tracker.runningSince ? { ...s.tracker, runningSince: null } : s.tracker,
        }))
      // A new session takes over the folder's recent unfinished list (another agent's, or an earlier OpenCode one).
      const cwd = load(harness, sid).cwd
      if (l.isRoot && cwd && carryOverNow({ harness, session: sid }, cwd)) {
        log(`${sid}: took over the folder's unfinished list`)
        const model = l.model
        l.handoffSummary = fillSummary({ harness, session: sid }, p => ask(p, model)).catch(e =>
          log(`handoff summary: ${String(e)}`),
        )
      }
    }
    return l.isRoot ? l : null
  }

  const push = (l: Live, e: AgentEvent) => {
    l.events.push(e)
    if (l.events.length > maxEvents) l.events.splice(0, l.events.length - maxEvents)
  }

  const step = (sid: string, ev: 'turnStart' | 'tool' | 'turnEnd' | 'manual', reply?: string | null) => {
    let isDue = false
    upd(sid, s => {
      const r = gate(s.gate, ev, now(), { every: opt.every, gapMs: opt.gapMs, reply })
      isDue = r.isDue
      return sameGate(r.gate, s.gate) ? s : { ...s, gate: r.gate }
    })
    return isDue
  }

  // --- The tracker -----------------------------------------------------------

  async function ask(prompt: string, sessionModel: ModelRef | null): Promise<{ text: string; model: string }> {
    if (opt.ask) {
      const a = await opt.ask(prompt)
      return { text: a.text, model: a.model ?? 'custom' }
    }
    if (!modelOrder) {
      let models: ModelInfo[] = []
      try {
        models = await host.models()
      } catch (e) {
        log(`model list: ${String(e)}`)
      }
      let current = sessionModel
      if (!current) current = await host.defaultModel().catch(() => null)
      modelOrder = candidates(models, current, opt.model ?? null)
      log(`tracker models: ${modelOrder.map(refLabel).join(', ') || '(none)'}`)
    }
    let last: unknown = new Error('no model to ask')
    // modelOrder is reassigned below, never mutated, so this walks the order it started with.
    for (const m of modelOrder) {
      try {
        // A model the gateway cannot serve has been seen to hang rather than fail: cap each try.
        const r = await withTimeout(host.generate({ prompt, model: m }), opt.askTimeoutMs ?? 20_000)
        if (r === 'timeout') throw new Error(`no answer in ${Math.round((opt.askTimeoutMs ?? 20_000) / 1000)}s`)
        // The one that answered goes first from now on.
        modelOrder = [m, ...modelOrder.filter(x => x !== m)]
        return { text: r.text, model: refLabel(m) }
      } catch (e) {
        last = e
        log(`tracker model ${refLabel(m)} failed: ${String(e).slice(0, 200)}`)
        // A refusal that will not change (no access, free tier): try the next one first from now on.
        if (modelOrder.length > 1) modelOrder = [...modelOrder.filter(x => x !== m), m]
      }
    }
    throw last
  }

  async function runTracker(sid: string, finalReply?: string): Promise<void> {
    const l = state(sid)
    if (l.running) {
      l.again = { finalReply: finalReply ?? l.again?.finalReply }
      return l.running
    }
    const run = (async () => {
      const before = upd(sid, s => ({ ...s, tracker: { ...s.tracker, runningSince: now() } }))
      const prompt = syncPrompt(before.tasks, finalReply, digestEvents(l.events))
      const t0 = now()
      try {
        const a = await ask(prompt, l.model)
        const s = upd(sid, s => applyAnswer(s, a.text, a.model, prompt.length))
        log(
          `tracker ${sid} via ${a.model} in ${now() - t0}ms: ${s.tasks.length} tasks${s.tracker.lastError ? ` (${s.tracker.lastError})` : ''}`,
        )
      } catch (e) {
        log(`tracker ${sid} failed after ${now() - t0}ms: ${String(e).slice(0, 200)}`)
        upd(sid, s => recordTrack(s, { error: String(e instanceof Error ? e.message : e).slice(0, 300) }))
      }
    })()
    l.running = run
    try {
      await run
    } finally {
      l.running = null
    }
    const again = l.again
    l.again = null
    if (again) await runTracker(sid, again.finalReply)
  }

  // --- The person's edits to the agent ----------------------------------------

  async function deliver(sid: string): Promise<boolean> {
    const l = state(sid)
    if (l.delivering) return false
    l.delivering = true
    let note: string | null = null
    let taken: Pick<Session, 'pending' | 'isPendingStructural'> = { pending: [], isPendingStructural: false }
    try {
      upd(sid, s => {
        const r = takeNote(s)
        note = r.note
        taken = { pending: s.pending, isPendingStructural: s.isPendingStructural }
        return r.session
      })
      if (note === null) return false
      const n = taken.pending.length
      try {
        await host.synthetic({
          sessionID: sid,
          text: note,
          description: `task-pane: ${n} edit${n === 1 ? '' : 's'} to the task list`,
          metadata: { source: 'task-pane' },
          // Before the agent's next model call, even mid-turn; never starts a turn.
          delivery: 'steer',
          resume: false,
        })
        l.pendingSig = ''
        return true
      } catch (e) {
        log(`deliver ${sid}: ${String(e)}`)
        const back = taken
        upd(sid, s => ({
          ...s,
          pending: [...back.pending, ...s.pending],
          isPendingStructural: s.isPendingStructural || back.isPendingStructural,
        }))
        return false
      }
    } finally {
      l.delivering = false
    }
  }

  let polls = 0
  let scannedAt = 0
  const here = opt.cwd ? realpath(opt.cwd) : null

  /**
   * Sessions this process has not heard from since it started (OpenCode
   * restarted, the plugin reloaded) but whose file got edits for the agent:
   * picked up when they belong to this plugin's directory.
   */
  async function discover() {
    if (!here) return
    const dir = path.dirname(sessionPath(harness, 'x'))
    let files: string[] = []
    try {
      files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
    } catch {
      return
    }
    const since = scannedAt
    scannedAt = now()
    for (const f of files) {
      let mtime = 0
      try {
        mtime = fs.statSync(path.join(dir, f)).mtimeMs
      } catch {
        continue
      }
      if (mtime <= Math.max(since, now() - 86_400_000)) continue
      const s = load(harness, f.slice(0, -5))
      if (live.has(s.session) || !s.pending.length || !s.cwd || realpath(s.cwd) !== here) continue
      await track(s.session)
    }
  }

  /** Checks each session's file for the pane's edits and delivers them when due. */
  function poll() {
    if (polls++ % 4 === 0) void discover().catch(e => log(`discover: ${String(e)}`))
    for (const [sid, l] of live) {
      if (!l.isRoot) continue
      let mtime = 0
      try {
        mtime = fs.statSync(sessionPath(harness, sid)).mtimeMs
      } catch {
        continue
      }
      const isDebounced = l.pendingSig !== '' && l.isWorking && now() - l.pendingSince >= debounceMs
      if (mtime === l.mtime && !isDebounced) continue
      l.mtime = mtime
      const s = load(harness, sid)
      if (!s.pending.length) {
        l.pendingSig = ''
        continue
      }
      const sig = s.pending.join('\n')
      if (sig !== l.pendingSig) {
        l.pendingSig = sig
        l.pendingSince = now()
      }
      // Urgent ("do next", "send now"): at once. Otherwise to a working agent
      // once the edits settle; an idle one gets them with the next prompt.
      if (s.isPendingUrgent || (l.isWorking && now() - l.pendingSince >= debounceMs)) void deliver(sid)
    }
  }

  // --- What OpenCode reports ----------------------------------------------------

  return {
    /** A user prompt is being admitted: a turn starts. Delivers queued edits with it. */
    async prompt(sid: string, text: string) {
      const l = await track(sid)
      if (!l) return
      push(l, { kind: 'user', text })
      l.isWorking = true
      l.lastReply = null
      // They wrote again: what the tracker added since has been seen.
      upd(sid, s => {
        const r = gate(s.gate, 'turnStart', now())
        return { ...seen(s), isWorking: true, gate: r.gate }
      })
      // A list just carried over: give its summary a moment to land in the note.
      if (l.handoffSummary) {
        await withTimeout(l.handoffSummary, 8000)
        l.handoffSummary = null
      }
      await withTimeout(deliver(sid), 3000)
    },
    async started(sid: string) {
      const l = await track(sid)
      if (!l) return
      l.isWorking = true
      upd(sid, s => (s.isWorking ? s : { ...s, isWorking: true }))
    },
    async tool(sid: string, e: AgentEvent) {
      const l = await track(sid)
      if (!l) return
      push(l, e)
      if (step(sid, 'tool')) void runTracker(sid)
    },
    async text(sid: string, text: string) {
      const l = await track(sid)
      if (!l || !text.trim()) return
      push(l, { kind: 'agent', text })
      l.lastReply = text
    },
    /** The turn ended (done, failed or stopped). */
    async ended(sid: string) {
      const l = await track(sid)
      if (!l) return
      l.isWorking = false
      upd(sid, s => (s.isWorking ? { ...s, isWorking: false } : s))
      if (step(sid, 'turnEnd', l.lastReply)) void runTracker(sid, l.lastReply ?? undefined)
    },
    async renamed(sid: string, title: string) {
      const l = await track(sid)
      if (!l) return
      upd(sid, s => (s.title === title ? s : { ...s, title }))
    },
    /** `/task-pane [sync|clear|show|hide-done|send|take [agent]|give [agent]]`: what it did, as one line or the list. */
    async command(sid: string, args: string): Promise<string> {
      const l = await track(sid)
      if (!l) return 'task-pane keeps lists for top-level sessions only.'
      const [verb0, arg] = args.trim().split(/\s+/)
      const verb = verb0?.toLowerCase() || 'show'
      if (verb === 'take' || verb === 'give') {
        const me = { harness, session: sid, cwd: load(harness, sid).cwd ?? opt.cwd ?? null }
        const model = l.model
        const askFn = (p: string) => ask(p, model)
        return (await (verb === 'take' ? takeList(me, arg, { ask: askFn }) : giveList(me, arg, { ask: askFn }))).text
      }
      if (verb === 'sync') {
        step(sid, 'manual')
        await runTracker(sid, l.lastReply ?? undefined)
        const s = load(harness, sid)
        return s.tracker.lastError
          ? `tracker: ${s.tracker.lastError}`
          : `${s.tasks.filter(t => t.status === 'done').length}/${s.tasks.length} tasks`
      }
      if (verb === 'clear') {
        upd(sid, s => edit(s, { op: 'clear' }))
        return 'Cleared the task list.'
      }
      if (verb === 'hide-done') {
        const s = upd(sid, s => edit(s, { op: 'hideDone' }))
        return s.hideDone ? 'Hiding finished tasks.' : 'Showing finished tasks.'
      }
      if (verb === 'send') {
        return (await deliver(sid)) ? 'Sent your edits to the agent.' : 'No edits to send.'
      }
      const s = load(harness, sid)
      return s.tasks.length ? toMarkdown(s.tasks) : 'No tasks yet.'
    },
    poll,
    deliver,
    /** Waits for every tracker call in flight (tests, shutdown). */
    async settle() {
      for (;;) {
        const runs = [...live.values()].flatMap(l => (l.running ? [l.running] : []))
        if (!runs.length) return
        await Promise.allSettled(runs)
      }
    },
    runTracker,
    start(pollMs = opt.pollMs ?? 500) {
      if (!timer) {
        timer = setInterval(poll, pollMs)
        timer.unref?.()
      }
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
    /** For tests. */
    live,
  }
}

const sameGate = (a: Gate, b: Gate) =>
  a.toolsSince === b.toolsSince &&
  a.lastRunAt === b.lastRunAt &&
  a.turnHasRun === b.turnHasRun &&
  a.turnUsedTools === b.turnUsedTools

/**
 * Folds a tracker answer into the session as it is now, not as it was when the
 * question was asked, so edits made while the tracker ran are kept.
 */
export function applyAnswer(s: Session, text: string, model: string, promptChars = 0): Session {
  const answer = parseSync(text)
  // OpenCode's stateless generate reports no token counts: estimate at 4 characters a token.
  const usage = { inTokens: Math.round(promptChars / 4), outTokens: Math.round(text.length / 4), model }
  if (!answer) return recordTrack(s, { tasks: s.tasks, isChanged: false, isUnreadable: true, answer: null, usage })
  // Everything the tracker adds is new until the person writes again or opens the panel:
  // OpenCode's server cannot tell whether they are looking.
  const tasks = mergeTracked(s.tasks, answer, true)
  return recordTrack(s, {
    tasks,
    isChanged: JSON.stringify(tasks) !== JSON.stringify(s.tasks),
    isUnreadable: false,
    answer,
    usage,
  })
}
