// The session file every adapter and the tmux pane share, on Node (or Bun).
// One JSON file per session under $TASK_PANE_HOME (default ~/.task-pane), plus
// an append-only event log for adapters that only see hook payloads.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { digestEvents, type AgentEvent } from './events.ts'
import { freshSession, hasOpenWork, receiveHandoff, reviveSession, type Session } from './session.ts'
import { handoffSummaryPrompt, harnessLabel } from './tasks.ts'
import type { Ask } from './tracker.ts'

export const home = () => process.env.TASK_PANE_HOME || path.join(os.homedir(), '.task-pane')

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
export const sessionPath = (harness: string, session: string) =>
  path.join(home(), 'sessions', safe(harness), `${safe(session)}.json`)
export const eventsPath = (harness: string, session: string) =>
  path.join(home(), 'sessions', safe(harness), `${safe(session)}.events.jsonl`)

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** Runs `fn` holding the session's lock: a directory, so taking it is atomic. */
function locked<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const start = Date.now()
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch {
      let age = 0
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs
      } catch {
        continue
      }
      // A holder that died leaves the lock behind: take it over after 5s.
      if (age > 5_000) {
        fs.rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() - start > 4_000) throw new Error(`task-pane: ${lock} is held`)
      sleep(8)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

function readFile(file: string, harness: string, session: string): Session | null {
  try {
    return reviveSession(JSON.parse(fs.readFileSync(file, 'utf8')), harness, session)
  } catch {
    return null
  }
}

function writeFile(file: string, s: Session) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

export function load(harness: string, session: string): Session {
  return readFile(sessionPath(harness, session), harness, session) ?? freshSession(harness, session)
}

/** Read, change and write the session under its lock. `fn` returns the new session. */
export function update(harness: string, session: string, fn: (s: Session) => Session): Session {
  const file = sessionPath(harness, session)
  return locked(file, () => {
    const before = readFile(file, harness, session) ?? freshSession(harness, session)
    const after = fn(before)
    if (after !== before || !fs.existsSync(file)) writeFile(file, { ...after, updatedAt: Date.now() })
    return after
  })
}

export function appendEvent(harness: string, session: string, e: AgentEvent) {
  const file = eventsPath(harness, session)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`)
  // Keep the log short: past 512 KB, only the newest 500 events stay.
  try {
    if (fs.statSync(file).size > 512 * 1024) {
      const keep = fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-500)
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${keep.join('\n')}\n`)
      fs.renameSync(tmp, file)
    }
  } catch {
    // Another writer got there first: the next append trims.
  }
}

/** The newest `max` events of the session's log. */
export function readEvents(harness: string, session: string, max = 200): AgentEvent[] {
  try {
    const lines = fs.readFileSync(eventsPath(harness, session), 'utf8').trimEnd().split('\n')
    return lines.slice(-max).flatMap(l => {
      try {
        return [JSON.parse(l) as AgentEvent]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

export type SessionInfo = {
  harness: string
  session: string
  file: string
  updatedAt: number
  cwd: string | null
  title: string | null
}

/** Every stored session, newest first. */
export function listSessions(): SessionInfo[] {
  const root = path.join(home(), 'sessions')
  const out: SessionInfo[] = []
  let harnesses: string[] = []
  try {
    harnesses = fs.readdirSync(root)
  } catch {
    return []
  }
  for (const h of harnesses) {
    let files: string[] = []
    try {
      files = fs.readdirSync(path.join(root, h)).filter(f => f.endsWith('.json'))
    } catch {
      continue
    }
    for (const f of files) {
      const file = path.join(root, h, f)
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Session>
        out.push({
          harness: h,
          session: typeof raw.session === 'string' ? raw.session : f.slice(0, -5),
          file,
          updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : fs.statSync(file).mtimeMs,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
          title: typeof raw.title === 'string' ? raw.title : null,
        })
      } catch {
        // A file mid-write or not ours: skip it.
      }
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * An `Ask` that runs a shell command: the prompt on stdin, the answer on stdout.
 * For harnesses whose hooks cannot call a model themselves.
 */
export function commandAsk(command: string, opt: { timeoutMs?: number; model?: string } = {}): Ask {
  return (prompt, signal) =>
    new Promise((resolve, reject) => {
      const p = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'], signal })
      let out = ''
      let err = ''
      const timer = setTimeout(() => p.kill('SIGTERM'), opt.timeoutMs ?? 90_000)
      p.stdout.on('data', d => (out += d))
      p.stderr.on('data', d => (err += d))
      p.on('error', e => {
        clearTimeout(timer)
        reject(e)
      })
      p.on('close', code => {
        clearTimeout(timer)
        if (code === 0) resolve({ text: out, model: opt.model })
        else reject(new Error(`${command.split(/\s+/)[0]} exited ${code}: ${err.trim().slice(-300)}`))
      })
      // A command that exits without reading the prompt closes the pipe (EPIPE, seen on Linux).
      // Its exit code still decides the answer, so the write error is not a failure of its own.
      p.stdin.on('error', () => {})
      p.stdin.end(prompt)
    })
}

/**
 * An `Ask` through the Anthropic API (Claude Haiku 5.5 by default): credentials
 * from ANTHROPIC_API_KEY or an `ant auth login` profile. The SDK is an optional
 * dependency, loaded on first use.
 */
export function anthropicAsk(opt: { model?: string; maxTokens?: number } = {}): Ask {
  const model = opt.model ?? process.env.TASK_PANE_ANTHROPIC_MODEL ?? 'claude-haiku-5-5'
  return async (prompt, signal) => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const client = new Anthropic()
    const m = await client.messages.create(
      {
        model,
        max_tokens: opt.maxTokens ?? 2048,
        thinking: { type: 'disabled' },
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: prompt }],
      },
      { signal },
    )
    if (m.stop_reason === 'refusal') throw new Error('the tracker model declined')
    const text = m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
    return { text, inTokens: m.usage.input_tokens, outTokens: m.usage.output_tokens, model }
  }
}

// --- Handing work between agents --------------------------------------------

const real = (p: string) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

export type Ref = { harness: string; session: string }

/**
 * How recent a session must be for a new one in its folder to carry its list
 * over by itself. Off unless TASK_PANE_CARRY_HOURS is set: people often run
 * agents side by side in one folder on unrelated work.
 */
export const carryOverMaxAgeMs = () => {
  const h = Number(process.env.TASK_PANE_CARRY_HOURS ?? 0)
  return Number.isFinite(h) && h > 0 ? h * 3_600_000 : 0
}

/**
 * The session a new one in `cwd` should take over: the newest other session in
 * the same folder, active within `maxAgeMs`, with open tasks, not handed on yet.
 */
export function findCarryOver(
  to: Ref,
  cwd: string,
  maxAgeMs = carryOverMaxAgeMs(),
  now = Date.now(),
  from?: string,
): SessionInfo | null {
  if (!maxAgeMs) return null
  const here = real(cwd)
  for (const s of listSessions()) {
    if (s.harness === to.harness && s.session === to.session) continue
    if (from && s.harness !== from) continue
    if (!s.cwd || real(s.cwd) !== here || now - s.updatedAt > maxAgeMs) continue
    const full = load(s.harness, s.session)
    if (isHandedOn(full) || full.handoff || !hasOpenWork(full)) continue
    return s
  }
  return null
}

/** A few lines on where the work stands, from a cheap model; null when it can't say. */
export async function summarize(from: Session, ask: Ask | null, signal?: AbortSignal): Promise<string | null> {
  if (!ask) return null
  try {
    const digest = digestEvents(readEvents(from.harness, from.session, 120), 8000)
    const a = await ask(handoffSummaryPrompt(from.tasks, digest), signal)
    const text = a.text.trim()
    return text ? text.slice(0, 1500) : null
  } catch {
    return null
  }
}

/** Moves `from`'s list into `to` at once; `from` is marked as handed on. */
export function handoffNow(
  from: Ref,
  to: Ref & { cwd?: string | null },
  summary: string | null = null,
): Session | null {
  const src = load(from.harness, from.session)
  if (!src.tasks.length) return null
  update(from.harness, from.session, s => ({
    ...s,
    handedTo: { harness: to.harness, session: to.session, at: Date.now() },
  }))
  return update(to.harness, to.session, t => receiveHandoff({ ...t, cwd: t.cwd ?? to.cwd ?? null }, src, summary))
}

/** The same, with a model-written summary first (when `ask` can give one). */
export async function handoff(
  from: Ref,
  to: Ref & { cwd?: string | null },
  opt: { ask?: Ask | null; summary?: string | null } = {},
): Promise<Session | null> {
  const src = load(from.harness, from.session)
  if (!src.tasks.length) return null
  const summary = opt.summary !== undefined ? opt.summary : await summarize(src, opt.ask ?? null)
  return handoffNow(from, to, summary)
}

/**
 * At a new session's start: take over the folder's recent unfinished list at
 * once, if any, unless this session already has one. Off with TASK_PANE_CARRY_HOURS=0.
 */
export function carryOverNow(to: Ref, cwd: string): Session | null {
  const mine = load(to.harness, to.session)
  if (mine.tasks.length || mine.handoff) return null
  const src = findCarryOver(to, cwd)
  return src ? handoffNow(src, { ...to, cwd }) : null
}

/**
 * Adds the "where it stands" summary to a handoff whose note hasn't gone out
 * yet: hook adapters move the list at once and write the summary after, in the
 * background. Whether it was added.
 */
export async function fillSummary(to: Ref, ask: Ask | null): Promise<boolean> {
  const s = load(to.harness, to.session)
  if (!s.handoff || s.handoff.summary) return false
  const h = s.handoff
  const summary = await summarize(load(h.from, h.fromSession), ask)
  if (!summary) return false
  let isSet = false
  update(to.harness, to.session, x => {
    if (!x.handoff || x.handoff.fromSession !== h.fromSession || x.handoff.summary) return x
    isSet = true
    return { ...x, handoff: { ...x.handoff, summary } }
  })
  return isSet
}

/** `carryOverNow`, then its summary. For adapters that can wait in the background. */
export async function carryOver(to: Ref, cwd: string, opt: { ask?: Ask | null } = {}): Promise<Session | null> {
  const r = carryOverNow(to, cwd)
  if (r && opt.ask) await fillSummary(to, opt.ask)
  return r ? load(to.harness, to.session) : null
}

// --- take / give: the same words in every agent ------------------------------

/** What people type for each agent. */
const AGENT_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  cc: 'claude-code',
  codex: 'codex',
  opencode: 'opencode',
  oc: 'opencode',
  pi: 'pi',
  antigravity: 'antigravity',
  agy: 'antigravity',
  gemini: 'antigravity',
}
/** An agent's harness id from what was typed; undefined for nothing typed. */
export const agentName = (typed?: string | null) =>
  typed?.trim() ? (AGENT_ALIASES[typed.trim().toLowerCase()] ?? typed.trim().toLowerCase()) : undefined

/** A session named exactly, as pickers pass it: `@codex/<session id>`. */
export const sessionToken = (s: Ref) => `@${s.harness}/${s.session}`
const byToken = (typed?: string | null): SessionInfo | undefined => {
  const m = typed?.trim().match(/^@([^/\s]+)\/(\S+)$/)
  return m ? listSessions().find(s => s.harness === m[1] && s.session === m[2]) : undefined
}

/** Handed on, to a session that still exists: if that one was deleted, the list is free again. */
export const isHandedOn = (s: Session) => {
  const h = s.handedTo
  return h !== null && fs.existsSync(sessionPath(h.harness, h.session))
}

const sameFolder = (a: string | null, b: string | null) => a !== null && b !== null && real(a) === real(b)

/** Unfinished lists in `cwd` another session could take, newest first (any age). */
export function takeable(cwd: string, except?: Ref, harness?: string): SessionInfo[] {
  return listSessions().filter(s => {
    if (except && s.harness === except.harness && s.session === except.session) return false
    if ((harness && s.harness !== harness) || !sameFolder(s.cwd, cwd)) return false
    const full = load(s.harness, s.session)
    return !isHandedOn(full) && hasOpenWork(full)
  })
}

/** Other agents' sessions in `cwd`, newest first: where a list can go. */
export function giveTargets(cwd: string, except?: Ref, harness?: string): SessionInfo[] {
  return listSessions().filter(
    s =>
      !(except && s.harness === except.harness && s.session === except.session) &&
      (!harness || s.harness === harness) &&
      sameFolder(s.cwd, cwd),
  )
}

const ago = (t: number, now: number) => {
  const m = Math.round((now - t) / 60_000)
  return m < 1
    ? 'now'
    : m < 60
      ? `${m} min ago`
      : m < 2880
        ? `${Math.round(m / 60)} h ago`
        : `${Math.round(m / 1440)} d ago`
}

/** How a session reads in a picker: `Codex "Release prep" (2 min ago)`. */
export const choiceLabel = (s: SessionInfo, now = Date.now()) =>
  `${harnessLabel(s.harness)}${s.title ? ` "${s.title.length > 30 ? `${s.title.slice(0, 29)}…` : s.title}"` : ''} (${ago(s.updatedAt, now)})`

/**
 * What H offers in a pane: a list with open work is given to another agent;
 * an empty or finished one takes a list over.
 */
export function handoffChoices(
  me: Ref,
  cwd: string | null,
  max = 9,
): { mode: 'give' | 'take'; options: SessionInfo[] } {
  const isGive = hasOpenWork(load(me.harness, me.session))
  if (!cwd) return { mode: isGive ? 'give' : 'take', options: [] }
  return isGive
    ? { mode: 'give', options: giveTargets(cwd, me).slice(0, max) }
    : { mode: 'take', options: takeable(cwd, me).slice(0, max) }
}

export type Moved = { isDone: boolean; text: string; session: Session | null }

/**
 * Where `take [agent]` would take from, or `give [agent]` give to; or, when
 * there's nothing to move, the plain answer. Pickers check with this first.
 */
export function findMove(
  me: Ref & { cwd: string | null },
  verb: 'take' | 'give',
  typed?: string | null,
): { other: SessionInfo } | { text: string } {
  const named = byToken(typed)
  if (named) return { other: named }
  const agent = agentName(typed)
  const who = agent ? `${harnessLabel(agent)} ` : ''
  if (verb === 'take') {
    const src = me.cwd ? takeable(me.cwd, me, agent)[0] : undefined
    return src ? { other: src } : { text: `No unfinished ${who}task list in this folder to take over.` }
  }
  if (!hasOpenWork(load(me.harness, me.session))) return { text: 'Nothing open on this list to give.' }
  const dest = me.cwd ? giveTargets(me.cwd, me, agent)[0] : undefined
  return dest
    ? { other: dest }
    : {
        text: `No ${agent ? harnessLabel(agent) : 'other agent'} session in this folder yet. Start it here first, then give the list (or take it from there).`,
      }
}

/** `take [agent]`: the newest unfinished list in this folder (that agent's, if named) joins this session's. */
export async function takeList(
  me: Ref & { cwd: string | null },
  typed?: string | null,
  opt: { ask?: Ask | null; from?: SessionInfo } = {},
): Promise<Moved> {
  const f = opt.from ? { other: opt.from } : findMove(me, 'take', typed)
  if ('text' in f) return { isDone: false, text: f.text, session: null }
  const src = f.other
  const n = load(src.harness, src.session).tasks.length
  const s = await handoff(src, me, opt.ask === undefined ? {} : { ask: opt.ask })
  if (!s) return { isDone: false, text: 'That list is empty.', session: null }
  return {
    isDone: true,
    text: `Took over ${harnessLabel(src.harness)}'s list (${n} task${n === 1 ? '' : 's'}). The agent will see it at its next step.`,
    session: s,
  }
}

/** `give [agent]`: this session's list goes to the newest session of that agent (or any other) in this folder. */
export async function giveList(
  me: Ref & { cwd: string | null },
  typed?: string | null,
  opt: { ask?: Ask | null; to?: SessionInfo } = {},
): Promise<Moved> {
  const f = opt.to ? { other: opt.to } : findMove(me, 'give', typed)
  if ('text' in f) return { isDone: false, text: f.text, session: null }
  const s = await handoff(me, f.other, opt.ask === undefined ? {} : { ask: opt.ask })
  return {
    isDone: Boolean(s),
    text: s
      ? `Gave this list to ${harnessLabel(f.other.harness)}. It will see it at its next step.`
      : 'That list is empty.',
    session: s,
  }
}

/**
 * The tracker model a tool outside any harness can use: TASK_PANE_ASK_CMD if
 * set, else the Anthropic API when credentials exist; null otherwise.
 */
export function defaultAsk(): Ask | null {
  const cmd = process.env.TASK_PANE_ASK_CMD
  if (cmd) return commandAsk(cmd)
  if (process.env.TASK_PANE_ASK === 'none') return null
  return anthropicAsk()
}
