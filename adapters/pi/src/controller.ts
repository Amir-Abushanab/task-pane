// One pi session's task list: watches the conversation, runs the tracker,
// keeps the shared session file, and hands the person's edits to the agent.
// No drawing here: the overlay (pane.ts) reads `s` and calls `apply`.
import * as fs from 'node:fs'
import {
  digestEvents,
  edit,
  freshSession,
  gate,
  mergeTracked,
  recordTrack,
  seen,
  summary,
  takeNote,
  track,
  type Ask,
  type Op,
  type Session,
  type Task,
} from '@task-pane/core'
import {
  carryOverNow,
  choiceLabel,
  fillSummary,
  giveList,
  handoffChoices,
  load,
  sessionPath,
  sessionToken,
  takeList,
  update,
} from '@task-pane/core/node'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { EventLog, NOTE_TYPE, SNAPSHOT_TYPE, eventsFromBranch, snapshotFromBranch, titleFromBranch } from './convert.ts'
import { pickTrackerModel, registryAsk, type ModelLike, type RegistryLike, type Spend } from './model.ts'

const HARNESS = 'pi'

/** The parts of pi's API the controller calls. */
export type PiLike = Pick<ExtensionAPI, 'appendEntry' | 'sendMessage' | 'getSessionName'> &
  Partial<Pick<ExtensionAPI, 'appendUsage'>>
/** The parts of an event's `ctx` the controller reads. */
export type CtxLike = Pick<ExtensionContext, 'cwd' | 'isIdle' | 'hasUI'> & {
  ui?: Pick<ExtensionContext['ui'], 'select'>
  sessionManager: Pick<ExtensionContext['sessionManager'], 'getSessionId' | 'getBranch'>
  modelRegistry: RegistryLike
  model: ModelLike | undefined
}

/** The boundary drafts pi accepts back from `turn_end` and `agent_before_settle`. */
type Draft =
  | { type: 'custom'; customType: string; data?: unknown }
  | { type: 'custom_message'; customType: string; content: string; display: boolean; details?: unknown }
type BoundaryIn = { entries: readonly unknown[]; outcome: string }
type BoundaryOut = { entries: unknown[]; continue?: boolean }

export type Options = {
  /** How often to look for the tmux pane's edits in the session file. */
  pollMs?: number
  /** Coalesces tracker runs that come due together (parallel tool calls). */
  trackDelayMs?: number
  /**
   * A non-urgent edit younger than this waits for the following step. Default 0: a step
   * boundary already gathers every edit since the last one into one note, and holding an
   * edit can push it past the agent's last step.
   */
  editSettleMs?: number
  /** Idle-time delay before mirroring the list into pi's session. */
  snapshotDelayMs?: number
  /** "provider/id" for the tracker; otherwise a cheap model of the current provider. */
  model?: string
  /** Replaces the model call (tests). */
  ask?: Ask
  now?: () => number
}

const sumNumbers = (a: unknown, b: unknown): unknown => {
  if (typeof a === 'number' || typeof b === 'number')
    return (typeof a === 'number' ? a : 0) + (typeof b === 'number' ? b : 0)
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const out: Record<string, unknown> = { ...(a as object) }
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? sumNumbers(out[k], v) : v
    return out
  }
  return a ?? b
}

const sameState = (a: Session, b: Session) =>
  JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 })

export class Controller {
  s: Session = freshSession(HARNESS, '')
  id: string | null = null
  readonly log = new EventLog()
  /** The pane has keyboard focus: the person is looking, so nothing the tracker adds is new. */
  focused = false
  /** The person hid the pane with /tasks. */
  shown = true
  tracking: AbortController | null = null
  /** Notes delivered this process, for the status line and tests. */
  notesSent = 0

  private ctx: CtxLike | null = null
  private title: string | null = null
  private lastEditAt = 0
  private snapshotJson = '[]'
  private spends: Spend[] = []
  private again: { reply: string | undefined } | null = null
  private trackTimer: ReturnType<typeof setTimeout> | null = null
  private trackReply: string | undefined
  private snapTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private mtime = 0
  private stopped = false
  private listeners = new Set<() => void>()
  private readonly opt: Required<Omit<Options, 'model' | 'ask'>> & Pick<Options, 'model' | 'ask'>

  private readonly pi: PiLike

  constructor(pi: PiLike, opt: Options = {}) {
    this.pi = pi
    this.opt = { pollMs: 1000, trackDelayMs: 250, editSettleMs: 0, snapshotDelayMs: 1500, now: Date.now, ...opt }
  }

  private now = () => this.opt.now()

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  private emit() {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // A drawing error must not break the agent.
      }
    }
  }

  /** The latest context: handlers pass theirs in, timers use the last one. */
  bind(ctx: CtxLike) {
    this.ctx = ctx
  }

  private get file() {
    return this.id ? sessionPath(HARNESS, this.id) : null
  }

  // --- The session file ------------------------------------------------------

  /** Read-modify-write under the file's lock; the result becomes our mirror. */
  write(fn: (s: Session) => Session) {
    if (!this.id) return
    const cwd = this.ctx?.cwd ?? null
    const title = this.title
    this.s = update(HARNESS, this.id, s => {
      const n = fn(s)
      return n.cwd === cwd && (!title || n.title === title) ? n : { ...n, cwd, title: title ?? n.title }
    })
    this.noteMtime()
    this.emit()
  }

  private noteMtime() {
    try {
      this.mtime = this.file ? fs.statSync(this.file).mtimeMs : 0
    } catch {
      this.mtime = 0
    }
  }

  /** Picks up what the tmux pane wrote. Returns whether anything changed. */
  poll(): boolean {
    const file = this.file
    if (!file || !this.id) return false
    let m = 0
    try {
      m = fs.statSync(file).mtimeMs
    } catch {
      return false
    }
    if (m === this.mtime) return false
    this.mtime = m
    const s = load(HARNESS, this.id)
    if (sameState(s, this.s)) return false
    if (s.pending.length > this.s.pending.length || s.isPendingUrgent !== this.s.isPendingUrgent)
      this.lastEditAt = this.now()
    this.s = s
    this.emit()
    this.scheduleSnapshot()
    return true
  }

  // --- Lifecycle -------------------------------------------------------------

  start(ctx: CtxLike, sessionName?: string) {
    this.bind(ctx)
    this.stopped = false
    this.id = ctx.sessionManager.getSessionId()
    const branch = ctx.sessionManager.getBranch() as unknown[]
    eventsFromBranch(branch, this.log)
    this.title = sessionName ?? titleFromBranch(branch)
    const snap = snapshotFromBranch(branch)
    this.snapshotJson = JSON.stringify(snap ?? [])
    const file = this.file!
    if (fs.existsSync(file)) {
      // The file is the newest copy: it has the tmux pane's edits too.
      this.s = load(HARNESS, this.id)
      if (this.s.isWorking || this.s.tracker.runningSince)
        this.write(s => ({ ...s, isWorking: false, tracker: { ...s.tracker, runningSince: null } }))
    } else {
      // A fork or a session whose file was removed: the branch's mirror, if any.
      this.s = { ...freshSession(HARNESS, this.id, ctx.cwd), tasks: snap ?? [] }
      // Written even when empty, so the terminal pane can see the session (and hand it a list).
      this.write(s => ({ ...s, tasks: snap ?? [] }))
    }
    // A new session takes over the folder's recent unfinished list (another agent's, or an earlier pi one).
    if (!this.s.tasks.length && ctx.cwd) {
      const got = carryOverNow({ harness: HARNESS, session: this.id }, ctx.cwd)
      if (got) {
        this.s = got
        void this.writeHandoffSummary()
      }
    }
    this.noteMtime()
    if (this.opt.pollMs > 0) {
      this.pollTimer = setInterval(() => this.poll(), this.opt.pollMs)
      this.pollTimer.unref?.()
    }
    this.emit()
  }

  /** The tracker's model, for a handoff's "where it stands" summary; null without one. */
  private summaryAsk(): Ask | null {
    if (this.opt.ask) return this.opt.ask
    const ctx = this.ctx
    const model = ctx ? pickTrackerModel(ctx.modelRegistry, ctx.model, this.opt.model) : undefined
    return ctx && model ? registryAsk(ctx.modelRegistry, model, sp => this.spends.push(sp)) : null
  }

  /** The "where it stands" part of a carried-over list; the poll picks it up. */
  async writeHandoffSummary() {
    if (!this.id) return
    await fillSummary({ harness: HARNESS, session: this.id }, this.summaryAsk()).catch(() => false)
  }

  private get me() {
    return { harness: HARNESS, session: this.id ?? '', cwd: this.ctx?.cwd ?? this.s.cwd }
  }

  /** `/tasks take [agent]` and `/tasks give [agent]`: what happened, in one line. */
  async move(verb: 'take' | 'give', typed?: string): Promise<string> {
    if (!this.id) return 'No session yet.'
    const opt = { ask: this.summaryAsk() }
    const r = await (verb === 'take' ? takeList(this.me, typed, opt) : giveList(this.me, typed, opt))
    this.s = load(HARNESS, this.id)
    this.noteMtime()
    this.emit()
    return r.text
  }

  /** H, or take/give with no agent named: pick from pi's own list; null when cancelled. */
  async pickMove(): Promise<string | null> {
    if (!this.id) return 'No session yet.'
    const c = handoffChoices(this.me, this.me.cwd)
    const isTake = c.mode === 'take'
    if (!c.options.length)
      return isTake
        ? 'No unfinished list in this folder to take over.'
        : 'No other agent in this folder yet: start one here first.'
    const labels = c.options.map(o => choiceLabel(o))
    const ui = this.ctx?.hasUI ? this.ctx.ui : undefined
    if (!ui?.select) return this.move(c.mode, sessionToken(c.options[0]!))
    const picked = await ui.select(isTake ? 'Take over a list' : 'Give this list to', labels)
    const i = picked === undefined ? -1 : labels.indexOf(picked)
    return i < 0 ? null : this.move(c.mode, sessionToken(c.options[i]!))
  }

  stop() {
    this.stopped = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.trackTimer) clearTimeout(this.trackTimer)
    if (this.snapTimer) clearTimeout(this.snapTimer)
    this.pollTimer = this.trackTimer = this.snapTimer = null
    this.again = null
    this.tracking?.abort()
    this.flushSnapshot()
    this.flushUsage()
    if (this.id && (this.s.isWorking || this.s.tracker.runningSince))
      this.write(s => ({ ...s, isWorking: false, tracker: { ...s.tracker, runningSince: null } }))
    this.listeners.clear()
  }

  /** /tree moved to another point: the list is the one that branch last had. */
  onTree(ctx: CtxLike) {
    this.bind(ctx)
    this.tracking?.abort()
    const branch = ctx.sessionManager.getBranch() as unknown[]
    eventsFromBranch(branch, this.log)
    const tasks = snapshotFromBranch(branch) ?? []
    this.snapshotJson = JSON.stringify(tasks)
    this.write(s => ({ ...s, tasks, pending: [], isPendingStructural: false, isPendingUrgent: false, history: [] }))
  }

  setTitle(name: string | null | undefined) {
    if (!name || name === this.title) return
    this.title = name
    if (this.file && fs.existsSync(this.file)) this.write(s => s)
  }

  // --- The agent's side ------------------------------------------------------

  /** A message finished: user, assistant or tool result. */
  onMessage(m: unknown) {
    this.log.add(m)
  }

  /**
   * A prompt from the person starts a turn. Edits queued while pi was idle go
   * along as one note; what was marked new has been seen.
   */
  onPrompt(
    prompt: string | undefined,
    isUser: boolean,
  ): { customType: string; content: string; display: boolean } | undefined {
    if (isUser && !this.title && prompt?.trim()) this.title = prompt.replace(/\s+/g, ' ').trim().slice(0, 80)
    this.poll()
    let note: string | null = null
    this.write(s => {
      let n: Session = { ...s, isWorking: true }
      if (isUser) n = seen({ ...n, gate: gate(n.gate, 'turnStart', this.now()).gate })
      const t = takeNote(n)
      note = t.note
      return t.session
    })
    if (!note) return undefined
    this.notesSent++
    return { customType: NOTE_TYPE, content: note, display: false }
  }

  onTool() {
    let due = false
    this.write(s => {
      const r = gate(s.gate, 'tool', this.now())
      due = r.isDue
      return { ...s, gate: r.gate, isWorking: true }
    })
    if (due) this.scheduleTrack()
  }

  onSettled() {
    let due = false
    this.write(s => {
      const r = gate(s.gate, 'turnEnd', this.now(), { reply: this.log.lastReply })
      due = r.isDue
      return { ...s, gate: r.gate, isWorking: false }
    })
    if (due) this.scheduleTrack(this.log.lastReply || undefined)
    this.flushUsage()
    this.scheduleSnapshot()
  }

  /**
   * At a step boundary (`turn_end`, `agent_before_settle`): the person's edits
   * as ONE note, and the list mirrored into pi's session for branches.
   * - Urgent edits ("do next", "send now") go now, and wake the agent if it was stopping.
   * - Other edits go when the agent is about to take another step (after `editSettleMs`,
   *   default 0); at the last step they wait for the next prompt.
   */
  onBoundary(ev: BoundaryIn, willContinue: boolean): BoundaryOut | undefined {
    if (ev.outcome !== 'completed' || !this.id) return undefined
    this.poll()
    const add: Draft[] = []
    let wake = false
    const s = this.s
    if (s.pending.length) {
      const urgent = s.isPendingUrgent
      const settled = this.now() - this.lastEditAt >= this.opt.editSettleMs
      if (urgent || (willContinue && settled)) {
        let note: string | null = null
        this.write(x => {
          const t = takeNote(x)
          note = t.note
          return t.session
        })
        if (note) {
          add.push({ type: 'custom_message', customType: NOTE_TYPE, content: note, display: false })
          this.notesSent++
          wake = urgent && !willContinue
        }
      }
    }
    const snap = JSON.stringify(this.s.tasks)
    if (snap !== this.snapshotJson) {
      add.push({ type: 'custom', customType: SNAPSHOT_TYPE, data: { tasks: this.s.tasks } })
      this.snapshotJson = snap
    }
    if (!add.length) return undefined
    return wake ? { entries: [...ev.entries, ...add], continue: true } : { entries: [...ev.entries, ...add] }
  }

  // --- The person's side -----------------------------------------------------

  /** One of the person's edits from the overlay. */
  apply(op: Op) {
    if (op.op === 'copy') return
    const before = this.s.pending.length
    this.write(s => seen(edit(s, op)))
    if (this.s.pending.length > before || op.op === 'send') this.lastEditAt = this.now()
    if (op.op === 'send' && this.ctx?.isIdle()) this.sendNow()
    this.scheduleSnapshot()
  }

  /** "Send now" while pi is idle: the note starts a turn. */
  sendNow() {
    let note: string | null = null
    this.write(s => {
      const t = takeNote(s)
      note = t.note
      return t.session
    })
    if (!note) return
    this.notesSent++
    this.pi.sendMessage(
      { customType: NOTE_TYPE, content: note, display: false },
      { triggerTurn: true, deliverAs: 'steer' },
    )
  }

  setFocused(v: boolean) {
    if (this.focused === v) return
    this.focused = v
    if (v && this.s.tasks.some(t => t.isNew)) this.write(seen)
    else this.emit()
  }

  setShown(v: boolean) {
    this.shown = v
    this.emit()
  }

  // --- The tracker -----------------------------------------------------------

  /** `/tasks sync`: run now, whatever the gate says. */
  syncNow() {
    this.write(s => ({ ...s, gate: gate(s.gate, 'manual', this.now()).gate }))
    void this.runTracker(this.ctx?.isIdle() ? this.log.lastReply || undefined : undefined)
  }

  /** The tracker model the person named (`--task-pane-model`), as provider/id. */
  setModel(model: string | undefined) {
    if (model) this.opt.model = model
  }

  trackerModel(): ModelLike | undefined {
    const ctx = this.ctx
    return ctx ? pickTrackerModel(ctx.modelRegistry, ctx.model, this.opt.model) : undefined
  }

  private scheduleTrack(reply?: string) {
    if (reply !== undefined) this.trackReply = reply
    if (this.trackTimer) clearTimeout(this.trackTimer)
    this.trackTimer = setTimeout(() => {
      this.trackTimer = null
      const r = this.trackReply
      this.trackReply = undefined
      void this.runTracker(r)
    }, this.opt.trackDelayMs)
  }

  /**
   * One tracker call. The model reads a snapshot; its answer is merged into
   * the list as it is when the answer comes back, so edits made meanwhile stay.
   * A run that comes due while one is out runs once more afterwards.
   */
  async runTracker(finalReply?: string): Promise<void> {
    if (this.stopped || !this.id) return
    if (this.tracking) {
      this.again = { reply: finalReply ?? this.again?.reply }
      return
    }
    const ctx = this.ctx
    let ask = this.opt.ask
    let label: string | null = null
    if (!ask) {
      const model = ctx ? pickTrackerModel(ctx.modelRegistry, ctx.model, this.opt.model) : undefined
      if (!ctx || !model) {
        this.write(s =>
          recordTrack(s, { error: 'no model for the tracker: pick one with /model or TASK_PANE_PI_MODEL' }),
        )
        return
      }
      ask = registryAsk(ctx.modelRegistry, model, sp => this.spends.push(sp))
      label = `${model.provider}/${model.id}`
    }
    const ac = new AbortController()
    this.tracking = ac
    const snapshot: Task[] = this.s.tasks
    this.write(s => ({ ...s, tracker: { ...s.tracker, runningSince: this.now() } }))
    try {
      const r = await track({
        tasks: snapshot,
        digest: digestEvents(this.log.events),
        finalReply,
        ask,
        isAway: !this.focused,
        signal: ac.signal,
      })
      if (ac.signal.aborted) throw new Error('aborted')
      if (!r.usage.model) r.usage.model = label
      // The call took a while: merge the answer onto the list as it is now, so edits made meanwhile stay.
      this.write(s => {
        if (!r.answer) return recordTrack(s, { ...r, tasks: s.tasks })
        const tasks = mergeTracked(s.tasks, r.answer, !this.focused)
        return recordTrack(s, { ...r, tasks, isChanged: JSON.stringify(tasks) !== JSON.stringify(s.tasks) })
      })
    } catch (e) {
      if (ac.signal.aborted) {
        if (this.id) this.write(s => ({ ...s, tracker: { ...s.tracker, runningSince: null } }))
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        this.write(s => recordTrack(s, { error: msg.slice(0, 300) }))
      }
    } finally {
      if (this.tracking === ac) this.tracking = null
      this.emit()
      this.flushUsage()
      this.scheduleSnapshot()
      const again = this.again
      this.again = null
      if (again && !this.stopped) void this.runTracker(again.reply)
    }
  }

  // --- Mirroring into pi's session ---------------------------------------------

  private scheduleSnapshot() {
    if (this.snapTimer) clearTimeout(this.snapTimer)
    this.snapTimer = setTimeout(() => {
      this.snapTimer = null
      this.flushSnapshot()
    }, this.opt.snapshotDelayMs)
    this.snapTimer.unref?.()
  }

  /** While idle, mirror the list into pi's session; during a run the next boundary does it. */
  flushSnapshot() {
    if (!this.ctx || !this.id || !this.ctx.isIdle()) return
    const snap = JSON.stringify(this.s.tasks)
    if (snap === this.snapshotJson) return
    try {
      this.pi.appendEntry(SNAPSHOT_TYPE, { tasks: this.s.tasks })
      this.snapshotJson = snap
    } catch {
      // The session is closing: the file still has the list.
    }
  }

  /** Tracker spend goes into pi's own usage totals, one entry per model, while idle. */
  flushUsage() {
    if (!this.spends.length || !this.ctx?.isIdle() || !this.pi.appendUsage) return
    const by = new Map<string, Spend>()
    for (const sp of this.spends) {
      const key = `${sp.provider}/${sp.model}`
      const had = by.get(key)
      by.set(key, had ? { ...had, usage: sumNumbers(had.usage, sp.usage) } : sp)
    }
    this.spends = []
    for (const sp of by.values()) {
      try {
        this.pi.appendUsage({
          kind: 'task-pane',
          provider: sp.provider,
          model: sp.model,
          usage: sp.usage as never,
          note: 'tracker',
        })
      } catch {
        // Accounting only.
      }
    }
  }

  // --- For the UI ------------------------------------------------------------

  /** "syncing…", "2 edits queued", the tracker's last error: one line under the list. */
  statusText(): string | null {
    const s = this.s
    const parts: string[] = []
    if (this.tracking) parts.push('syncing…')
    if (s.pending.length) {
      const n = s.pending.length
      parts.push(`${n} edit${n > 1 ? 's' : ''} queued${s.isWorking ? '' : ' for your next message'}`)
    }
    if (!parts.length && s.tracker.lastError) parts.push(`tracker: ${s.tracker.lastError}`)
    return parts.length ? parts.join(' · ') : null
  }

  /** The footer status: progress and the current task. */
  footerText(): string | undefined {
    const sm = summary(this.s)
    if (!sm.total) return this.tracking ? '☐ tasks: syncing…' : undefined
    const cur = sm.current ? ` · ${sm.current.length > 40 ? `${sm.current.slice(0, 39)}…` : sm.current}` : ''
    return `☑ ${sm.done}/${sm.total}${cur}${this.tracking ? ' ⟳' : ''}${this.s.pending.length ? ` · ${this.s.pending.length}✎` : ''}`
  }
}
