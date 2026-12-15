import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Compare, Mode, Op, Press, PressedKey, Task, Tracker } from '../types'
import {
  applyOp,
  clearNew,
  composeNote,
  digest,
  HANDOFF_LINE,
  handoffNote,
  handoffSummaryPrompt,
  handoffTasks,
  looksLikePlan,
  harnessLabel,
  isAwayNow,
  isLookOver,
  markNew,
  normalize,
  mergeSync,
  parseOp,
  parseSync,
  rollup,
  rows,
  syncPrompt,
  toMarkdown,
  KEY_ACTIONS,
  keyMatches,
  isKeyAction,
  keyLabel,
  keyMap,
  normKey,
  pairLabel,
  rebind,
  type KeyAction,
} from './tree'
import { LABELS, MODES, addSpend, emptySpend, entryOf, kTokens, report, startCompare, usd } from './compare'
import type { Call } from './compare'

const PANE = 'task-pane'
const TITLE = 'Tasks'
const EMPTY = 'No tasks yet. They appear as the agent works; press a to add one.'

// Bump a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const tasksAtom = atom({ plugin: 'task-pane', key: 'tasks' } as const, [], { shape: 'tasks-1' })
const trackerAtom = atom(
  { plugin: 'task-pane', key: 'tracker' } as const,
  {
    mode: 'haiku',
    isPaused: false,
    showCost: false,
    showCache: false,
    hideDone: false,
    keys: {},
    lastError: null,
    lastMs: null,
    main: emptySpend(),
    haiku: emptySpend(),
  } as Tracker,
  { shape: 'tracker-7' },
)
const pressAtom = atom({ plugin: 'task-pane', key: 'press' } as const, { seq: 0, key: null } as Press, {
  shape: 'press-1',
})
const compareAtom = atom(
  { plugin: 'task-pane', key: 'compare' } as const,
  { ...startCompare([], 0, () => 0), isOn: false } as Compare,
  { shape: 'compare-3' },
)

// The tracker asks again after this many tool calls and this long, whichever is later.
const SYNC_EVERY_TOOLS = 4
const SYNC_EVERY_MS = 30_000
// Edits made within this window go to the agent as one note.
const NOTE_DELAY_MS = 1_500

let seq = 0
const newId = () => `t${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`

// Per-copy bookkeeping; a reload starts it over, which only costs one early sync.
let isSyncing = false
let queued: { reason: Reason; finalReply?: string } | null = null
let lastSync = 0
let toolsSinceSync = 0
let toolsThisTurn = 0
let isFirstOfTurn = false
let hasOpened = false
/** Key labels follow the keyboard: ⌥ ⏎ ⌫ on a Mac, alt enter del elsewhere. */
let platform = 'unknown'

/**
 * Gives the pane the keyboard. It only takes the keys over an empty prompt
 * (and filling the prompt again takes them back), so a draft waits aside
 * until the keys come back.
 */
async function enterPane($: $) {
  hasOpened = true
  const draft = await $.prompt.read().catch(() => null)
  if (draft?.text) {
    setAside = (setAside ?? '') + draft.text
    await $.prompt.fill({ text: '', mode: 'replace' })
  }
  await openFocused($)
}

/** Opens the pane with the keys. */
async function openFocused($: $) {
  await $.ui.open({ id: PANE, title: TITLE, focus: true })
}

/** What the list is doing, as it last said: typing takes every key, a clear asks for one. */
let listMode = { isEditing: false, isClearing: false }

/**
 * /taskpane. A reload can run before the terminal's prompt is up, when
 * registering throws; it is tried again a second later and at the next prompt,
 * and nothing else at start waits on it.
 */
let isCommandRegistered = false
let commandRetries = 0
async function registerCommand($: $) {
  if (isCommandRegistered) return
  try {
    await $.command.register({
      name: 'taskpane',
      description:
        'Task pane: show or hide it, or show | hide | pause | resume | sync | clear | take [agent] | give [agent] | keys [action key|reset] | mode main|haiku|mix | compare [off|report] | vote A|B|C | cost [on|off] | cache [on|off]',
    })
    isCommandRegistered = true
  } catch {
    if (commandRetries++ < 30) $.clock.after(1000, () => void registerCommand($).catch(() => {}))
  }
}
/** The prompt's draft, set aside while ctrl+x t holds the pane. */
let setAside: string | null = null

async function restoreDraft($: $) {
  const text = setAside
  setAside = null
  if (!text) return
  const now = await $.prompt.read().catch(() => null)
  await $.prompt.fill({ text: text + (now?.text ?? ''), mode: 'replace' })
}

const isKeyOverrides = (v: unknown): v is Record<string, string[]> =>
  typeof v === 'object' &&
  v !== null &&
  Object.values(v).every(ks => Array.isArray(ks) && ks.every(k => typeof k === 'string'))
/** The chord that jumps from the prompt into the pane. */
const ENTER_CHORD = KEY_ACTIONS.open.keys[0]
/**
 * The small model the tracker asks. The alias `haiku` resolves, like `--model
 * haiku`, to the newest Haiku this Claude Code knows (or ANTHROPIC_DEFAULT_HAIKU_MODEL),
 * so a new generation arrives with Claude Code's own update. TASK_PANE_MODEL overrides it.
 */
let smallModel = 'haiku'
/**
 * Whether the terminal window has the focus, as the engine reports it. Tasks the
 * tracker adds while it is `blurred` are marked new, and the marks clear when the
 * person leaves again after looking, or sends a message. Where the terminal does
 * not report focus (`unknown`), everything added since the person's last message
 * counts as new.
 */
let focus: 'focused' | 'blurred' | 'unknown' = 'unknown'
/** Focus is trusted once it has been seen going out (isAwayNow). */
let hasSeenBlur = false
/** Rex reports tab switches but not leaving the app (tested 2026-12-14). */
let isRex = false
/** Diagnostics: TASK_PANE_FOCUS_LOG names a file that gets every focus change the terminal reports. */
let focusLogPath: string | null = null
let focusLog: string[] = []
const isAway = () => isAwayNow(focus, hasSeenBlur, isRex)
let notes: string[] = []
let isNoteStructural = false
let isNoteTimed = false

type $ = EngineInterface

async function dropNewMarks($: $) {
  const ts = await read($, tasksAtom)
  if (ts.some(t => t.isNew)) await save($, clearNew)
}

async function save($: $, change: (ts: Task[]) => Task[]) {
  const next = await update($, tasksAtom, ts => rollup(change(ts)), { lasts: 'transcript' })
  void mirror($, next)
  if (next.length > 0 && !hasOpened) {
    hasOpened = true
    void $.ui.open({ id: PANE, title: TITLE })
  }
  return next
}

// --- The shared session file --------------------------------------------
// ~/.task-pane/sessions/claude-code/<session>.json, the format every task-pane
// adapter writes, so the terminal pane (`task-pane watch`) can show this list
// and edit it. The pane's edits arrive as a newer file with `pending` lines:
// they are pulled in before each write and once a second.

let sharedFile: string | null = null
let sharedCwd: string | null = null
/** The file's `updatedAt` as this mod last wrote or read it. */
let sharedAt = 0
let isSharing = false
/** This list went to another agent (kept in the file, so it isn't carried over twice). */
let sharedHandedTo: unknown = null
/** A list handed to this session, its note not sent yet. */
let handoff: { from: string; summary: string | null } | null = null

async function sharedPath($: $): Promise<string | null> {
  if (sharedFile) return sharedFile
  const root = (await $.env.get('TASK_PANE_HOME')) || `${(await $.env.get('HOME')) ?? ''}/.task-pane`
  if (root === '/.task-pane') return null
  const id = (await $.session.id()).replace(/[^A-Za-z0-9._-]/g, '_')
  sharedCwd = await $.session.cwd().catch(() => null)
  sharedFile = `${root}/sessions/claude-code/${id}.json`
  return sharedFile
}

type SharedDoc = {
  updatedAt?: number
  tasks?: unknown
  pending?: unknown
  isPendingStructural?: unknown
  isPendingUrgent?: unknown
  hideDone?: unknown
  harness?: unknown
  session?: unknown
  cwd?: unknown
  handoff?: unknown
  handedTo?: unknown
  title?: unknown
}

/** Takes the pane's edits from the file. Whether the list changed. */
async function pullShared($: $): Promise<boolean> {
  const file = await sharedPath($)
  if (!file || !(await $.fs.exists(file))) return false
  let doc: SharedDoc
  try {
    doc = JSON.parse(await $.fs.read(file)) as SharedDoc
  } catch {
    return false
  }
  sharedHandedTo = doc.handedTo ?? null
  if (typeof doc.updatedAt !== 'number' || doc.updatedAt <= sharedAt) return false
  sharedAt = doc.updatedAt
  // A list handed over from another agent (`task-pane handoff`): its own note, first.
  const h = doc.handoff as { from?: unknown; summary?: unknown } | null | undefined
  if (h && typeof h.from === 'string')
    handoff = { from: h.from, summary: typeof h.summary === 'string' ? h.summary : null }
  const lines = (
    Array.isArray(doc.pending) ? doc.pending.filter((x): x is string => typeof x === 'string') : []
  ).filter(l => l !== HANDOFF_LINE)
  if (handoff && !lines.length) void flushNotes($)
  if (Array.isArray(doc.tasks)) {
    const incoming = doc.tasks as Task[]
    await update($, tasksAtom, () => rollup(incoming), { lasts: 'transcript' })
  }
  if (typeof doc.hideDone === 'boolean') {
    const want = doc.hideDone
    await setTracker($, t => (t.hideDone === want ? t : { ...t, hideDone: want }))
  }
  if (lines.length) {
    notes.push(...lines.map(l => `${l} (from the terminal pane)`))
    isNoteStructural ||= doc.isPendingStructural === true
    if (doc.isPendingUrgent === true) void flushNotes($)
    else if (!isNoteTimed) {
      isNoteTimed = true
      $.clock.after(NOTE_DELAY_MS, () => void flushNotes($))
    }
  }
  return true
}

async function mirror($: $, _ts: Task[]) {
  if (isSharing) return
  isSharing = true
  try {
    const file = await sharedPath($)
    if (!file) return
    await pullShared($)
    const [ts, t] = [await read($, tasksAtom), await read($, trackerAtom)]
    const now = Math.max(Date.now(), sharedAt + 1)
    const doc = {
      v: 1,
      harness: 'claude-code',
      session: await $.session.id(),
      cwd: sharedCwd,
      title: null,
      updatedAt: now,
      tasks: ts,
      pending: [],
      isPendingStructural: false,
      isPendingUrgent: false,
      history: [],
      handoff: null,
      handedTo: sharedHandedTo,
      hideDone: t.hideDone,
      isWorking: false,
      gate: { toolsSince: 0, lastRunAt: 0, turnHasRun: false, turnUsedTools: false },
      tracker: { runs: 0, inTokens: 0, outTokens: 0, lastAt: null, lastError: null, model: t.mode, runningSince: null },
    }
    await $.fs.write(`${file}.tmp`, JSON.stringify(doc, null, 2))
    await $.fs.rename(`${file}.tmp`, file)
    sharedAt = now
  } catch {
    // A file that cannot be written leaves the pane working.
  } finally {
    isSharing = false
  }
}

// --- Taking over another agent's list ---------------------------------------
// `/taskpane take [harness]` takes over the newest unfinished list in this
// folder from any harness (Codex, OpenCode, pi, Antigravity, or another Claude
// Code session). With TASK_PANE_CARRY_HOURS set, a new session does it by
// itself for a list active that recently; off by default, since agents often
// run side by side in one folder on unrelated work.

type Found = {
  file: string
  doc: SharedDoc & { tasks: Task[]; harness: string; session: string; updatedAt: number }
  isHandedOn?: boolean
}

const sameDir = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/** Every other agent session in this folder, newest first. */
async function folderSessions($: $): Promise<Found[]> {
  const mine = await sharedPath($)
  if (!mine || !sharedCwd) return []
  const root = mine.slice(0, mine.lastIndexOf('/sessions/'))
  const out: Found[] = []
  for (const h of await $.fs.list(`${root}/sessions`).catch(() => [])) {
    for (const f of await $.fs.list(`${root}/sessions/${h.name}`).catch(() => [])) {
      if (!f.name.endsWith('.json')) continue
      const file = `${root}/sessions/${h.name}/${f.name}`
      if (file === mine) continue
      try {
        const doc = JSON.parse(await $.fs.read(file)) as SharedDoc
        if (typeof doc.updatedAt !== 'number' || typeof doc.cwd !== 'string' || !sameDir(doc.cwd, sharedCwd)) continue
        // Handed on, to a session that still exists: if that one was deleted, the list is free again.
        const to = doc.handedTo as { harness?: unknown; session?: unknown } | null | undefined
        const isHandedOn =
          typeof to?.harness === 'string' && typeof to.session === 'string'
            ? await $.fs
                .exists(`${root}/sessions/${to.harness}/${to.session.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
                .catch(() => true)
            : false
        out.push({
          file,
          isHandedOn,
          doc: {
            ...doc,
            updatedAt: doc.updatedAt,
            tasks: Array.isArray(doc.tasks) ? (doc.tasks as Task[]) : [],
            harness: typeof doc.harness === 'string' ? doc.harness : h.name,
            session: typeof doc.session === 'string' ? doc.session : f.name.slice(0, -5),
          },
        })
      } catch {
        // Half-written or not ours: skip.
      }
    }
  }
  return out.sort((x, y) => y.doc.updatedAt - x.doc.updatedAt)
}

const isTakeable = (f: Found) => !f.isHandedOn && f.doc.tasks.some(t => t.status !== 'done')

/** What people type for each agent, as in every other task-pane. */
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
const agentName = (typed?: string) =>
  typed?.trim() ? (AGENT_ALIASES[typed.trim().toLowerCase()] ?? typed.trim().toLowerCase()) : undefined

/** The newest takeable list here (that agent's, if named), active in the last `hours`. */
async function findCarryOver($: $, hours: number, from?: string): Promise<Found | null> {
  if (!(hours > 0)) return null
  const since = Date.now() - hours * 3_600_000
  return (
    (await folderSessions($)).find(
      f => isTakeable(f) && f.doc.updatedAt >= since && (!from || f.doc.harness === from) && !f.doc.handoff,
    ) ?? null
  )
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1
    ? 'now'
    : m < 60
      ? `${m} min ago`
      : m < 2880
        ? `${Math.round(m / 60)} h ago`
        : `${Math.round(m / 1440)} d ago`
}
const choiceLabel = (f: Found) => {
  const title =
    typeof f.doc.title === 'string' && f.doc.title
      ? ` "${f.doc.title.length > 30 ? `${f.doc.title.slice(0, 29)}…` : f.doc.title}"`
      : ''
  return `${harnessLabel(f.doc.harness)}${title} (${ago(f.doc.updatedAt)})`
}

// --- H: give this list away, or take one over ---------------------------------

type Picker = { mode: 'give' | 'take'; options: Found[] }
let picker: Picker | null = null

const pickerProps = () => (picker ? { mode: picker.mode, labels: picker.options.map(choiceLabel) } : null)

async function openPicker($: $) {
  const isGive = (await read($, tasksAtom)).some(t => t.status !== 'done')
  const all = await folderSessions($)
  const options = (isGive ? all : all.filter(isTakeable)).slice(0, 9)
  if (!options.length) {
    picker = null
    void $.ui.toast(
      isGive
        ? 'No other agent in this folder yet: start one here first'
        : 'No unfinished list in this folder to take over',
    )
    return
  }
  picker = { mode: isGive ? 'give' : 'take', options }
  await redraw($)
}

async function closePicker($: $) {
  picker = null
  await redraw($)
}

async function pickFromPicker($: $, n: number) {
  const p = picker
  picker = null
  const f = Number.isInteger(n) && n >= 1 ? p?.options[n - 1] : undefined
  if (!p || !f) return redraw($)
  void $.ui.toast(
    p.mode === 'take'
      ? `Taking over ${harnessLabel(f.doc.harness)}'s list…`
      : `Giving the list to ${harnessLabel(f.doc.harness)}…`,
  )
  const text = p.mode === 'take' ? await takeFound($, f) : await giveTo($, f)
  void $.ui.toast(text)
  await redraw($)
}

/** Draws the pane again for a change that isn't in an atom (the picker). */
const redraw = ($: $) => update($, pressAtom, p => ({ ...p }))

/** `/taskpane take [agent]` and `/taskpane give [agent]`; with no agent, the H picker. */
async function moveCommand($: $, verb: 'take' | 'give', typed: string | undefined): Promise<string> {
  const agent = agentName(typed)
  if (!agent) {
    hasOpened = true
    await openFocused($)
    await openPicker($)
    return picker ? `Pick a list by its number in the task pane (Esc cancels).` : ''
  }
  const all = await folderSessions($)
  const who = harnessLabel(agent)
  if (verb === 'take') {
    const f = all.find(x => isTakeable(x) && x.doc.harness === agent)
    return f ? takeFound($, f) : `No unfinished ${who} task list in this folder to take over.`
  }
  if (!(await read($, tasksAtom)).some(t => t.status !== 'done')) return 'Nothing open on this list to give.'
  const f = all.find(x => x.doc.harness === agent)
  return f
    ? giveTo($, f)
    : `No ${who} session in this folder yet. Start it here first, then give the list (or take it from there).`
}

async function takeFound($: $, f: Found): Promise<string> {
  const n = await takeOver($, f)
  return n === null
    ? 'Could not take that list over.'
    : `Took over ${harnessLabel(f.doc.harness)}'s list (${f.doc.tasks.length} task${f.doc.tasks.length === 1 ? '' : 's'}). The agent will see it at its next step.`
}

/** This list goes into another agent's session file, which that agent reads at its next step. */
async function giveTo($: $, { file }: Found): Promise<string> {
  const mine = await read($, tasksAtom)
  // The summary first: it's in the note the other agent gets.
  let summary: string | null = null
  try {
    const msgs = await $.session.messages({ as: 'api', last: 40 })
    if (!('deny' in msgs)) {
      const r = await $.model.complete({
        model: smallModel,
        prompt: handoffSummaryPrompt(mine, digest(msgs)),
        maxTokens: 600,
      })
      if (r.isAnswered && r.text.trim()) summary = r.text.trim().slice(0, 1500)
    }
  } catch {
    // No summary then.
  }
  // The other agent's own writes hold `<file>.lock`; wait for it briefly.
  for (let i = 0; i < 20 && (await $.fs.exists(`${file}.lock`).catch(() => false)); i++)
    await new Promise(r => $.clock.after(100, () => r(null)))
  let doc: SharedDoc & { harness?: unknown; session?: unknown }
  try {
    doc = JSON.parse(await $.fs.read(file)) as SharedDoc
  } catch {
    return 'Could not read that session.'
  }
  const theirs = Array.isArray(doc.tasks) ? (doc.tasks as Task[]) : []
  const pending = (
    Array.isArray(doc.pending) ? doc.pending.filter((x): x is string => typeof x === 'string') : []
  ).filter(l => l !== HANDOFF_LINE)
  const id = await $.session.id()
  const next = {
    ...doc,
    updatedAt: Date.now(),
    tasks: normalize([...theirs, ...handoffTasks(mine, newId, theirs)]),
    handoff: { from: 'claude-code', fromSession: id, summary },
    pending: [...pending, HANDOFF_LINE],
  }
  try {
    await $.fs.write(`${file}.tmp`, JSON.stringify(next, null, 2))
    await $.fs.rename(`${file}.tmp`, file)
  } catch {
    return 'Could not write to that session.'
  }
  const harness = typeof doc.harness === 'string' ? doc.harness : 'agent'
  sharedHandedTo = { harness, session: typeof doc.session === 'string' ? doc.session : '', at: Date.now() }
  void mirror($, mine)
  return `Gave this list to ${harnessLabel(harness)}. It will see it at its next step.`
}

/** The other agent's last few steps, for the summary. */
async function eventsDigest($: $, file: string): Promise<string> {
  const text = await $.fs.read(file.replace(/\.json$/, '.events.jsonl')).catch(() => '')
  const out: string[] = []
  for (const line of text.trim().split('\n').slice(-120)) {
    try {
      const e = JSON.parse(line) as { kind?: string; text?: string; name?: string }
      if (e.kind === 'user' && e.text) out.push(`User: ${e.text.slice(0, 600)}`)
      else if (e.kind === 'agent' && e.text) out.push(`Agent: ${e.text.slice(0, 600)}`)
      else if (e.kind === 'tool' && e.name) out.push(`Agent ran ${e.name}`)
    } catch {
      // Skip the line.
    }
  }
  return out.join('\n').slice(-8000)
}

/** At a new session's start, when TASK_PANE_CARRY_HOURS is set. */
async function carryOver($: $) {
  const hours = Number((await $.env.get('TASK_PANE_CARRY_HOURS')) ?? 0)
  if (!(hours > 0) || (await read($, tasksAtom)).length) return
  // Only a brand-new session: not a reload, a resume or one that kept its own file.
  const mine = await sharedPath($)
  if (!mine || (await $.fs.exists(mine))) return
  // Startup hooks add messages of their own: new means the agent hasn't answered yet.
  const seen = await $.session.messages({ as: 'api', last: 20 })
  if ('deny' in seen || seen.some(m => m.role === 'assistant')) return
  const found = await findCarryOver($, hours)
  if (found) await takeOver($, found)
}

/** `/taskpane take [harness]`: what it did, in one line. */
/** Moves the found list into this one; the number of tasks added, or null. */
async function takeOver($: $, { file, doc }: Found): Promise<number | null> {
  const me = { harness: 'claude-code', session: await $.session.id(), at: Date.now() }
  // Mark the source first, so no other session takes it too.
  try {
    await $.fs.write(`${file}.tmp`, JSON.stringify({ ...doc, handedTo: me }, null, 2))
    await $.fs.rename(`${file}.tmp`, file)
  } catch {
    return null
  }
  const before = await read($, tasksAtom)
  const incoming = handoffTasks(doc.tasks, newId, before)
  await update($, tasksAtom, ts => rollup(normalize([...ts, ...incoming])), { lasts: 'transcript' })
  handoff = { from: doc.harness, summary: null }
  hasOpened = true
  void $.ui.open({ id: PANE, title: TITLE })
  void $.ui.toast(`Took over ${harnessLabel(doc.harness)}'s task list`)
  void mirror($, await read($, tasksAtom))
  // The note goes out with a short summary of where the work stands, or without one after 15 s.
  let isSent = false
  const send = () => {
    if (isSent) return
    isSent = true
    void flushNotes($)
  }
  $.clock.after(15_000, send)
  void (async () => {
    try {
      const r = await $.model.complete({
        model: smallModel,
        prompt: handoffSummaryPrompt(doc.tasks, await eventsDigest($, file)),
        maxTokens: 600,
      })
      if (r.isAnswered && r.text.trim() && handoff) handoff = { ...handoff, summary: r.text.trim().slice(0, 1500) }
    } catch {
      // No summary then.
    }
    send()
  })()
  return incoming.length
}

function setTracker($: $, change: (t: Tracker) => Tracker) {
  return update($, trackerAtom, change)
}

// --- The person's edits, to the agent -----------------------------------

async function flushNotes($: $) {
  isNoteTimed = false
  if (notes.length === 0 && !handoff) return
  const ts = await read($, tasksAtom)
  const parts: string[] = []
  if (handoff) parts.push(handoffNote(handoff.from, handoff.summary, ts))
  if (notes.length) parts.push(composeNote(notes, ts, isNoteStructural && !handoff))
  const text = parts.join('\n\n')
  handoff = null
  notes = []
  isNoteStructural = false
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

/**
 * The list before each of the person's last edits in the pane, newest last,
 * with the ids right after it: tasks the tracker adds later survive an undo.
 */
let history: { before: Task[]; afterIds: string[] }[] = []
const HISTORY = 30

async function handleOp($: $, op: Op) {
  let line: string | undefined
  let isStructural = false
  let isUrgent = false
  if (op.op === 'copy') {
    const ts = await read($, tasksAtom)
    const r = await $.ui.copy({ text: toMarkdown(ts) })
    await $.ui.toast(r.isCopied ? `Copied ${ts.length} tasks as Markdown.` : 'Could not reach the clipboard.')
    return
  }
  if (op.op === 'send') {
    await flushNotes($)
    return
  }
  if (op.op === 'hideDone') {
    const t = await setTracker($, x => ({ ...x, hideDone: !x.hideDone }))
    await $.store.set('hideDone', t.hideDone)
    return
  }
  if (op.op === 'undo') {
    const h = history.pop()
    if (!h) return
    await save($, ts => {
      const after = new Set(h.afterIds)
      const back = new Set(h.before.map(t => t.id))
      const later = ts.filter(t => !after.has(t.id) && !back.has(t.id))
      const ids = new Set([...back, ...later.map(t => t.id)])
      return [...h.before, ...later.map(t => (t.parent && !ids.has(t.parent) ? { ...t, parent: null } : t))]
    })
    line = 'undid their last edit; the list is back as it was'
    isStructural = true
  } else {
    await save($, ts => {
      const r = applyOp(ts, op, newId)
      line = r.line
      isStructural = r.isStructural
      isUrgent = r.isUrgent === true
      // Edits the agent hears about can be undone; folding a branch cannot.
      if (r.line) history = [...history, { before: ts, afterIds: r.tasks.map(t => t.id) }].slice(-HISTORY)
      return r.tasks
    })
  }
  if (!line) return
  notes.push(line)
  isNoteStructural ||= isStructural
  if (isUrgent) return flushNotes($)
  if (!isNoteTimed) {
    isNoteTimed = true
    $.clock.after(NOTE_DELAY_MS, () => void flushNotes($))
  }
}

// --- The side tracker: the list, read off the conversation ------------

const isMode = (v: unknown): v is Mode => MODES.includes(v as Mode)

/** Why the tracker is asked: a plan forming, progress, a turn's end, the person. */
type Reason = 'plan' | 'progress' | 'final' | 'manual'

/** Whether the main conversation's prompt cache is warm; unknown counts as warm. */
async function isCacheWarm($: $) {
  const u = await $.session.usage()
  return u.promptCache?.isWarm ?? true
}

/** The session's own model, over the cached conversation. */
async function askMain($: $, ts: Task[], finalReply?: string): Promise<Call> {
  const started = await $.clock.now()
  const r = await $.model.fork({ prompt: syncPrompt(ts, finalReply) })
  const ms = (await $.clock.now()) - started
  const usage = 'usage' in r ? r.usage : undefined
  // A fork answers on the session's own model, which its result does not name.
  const model = 'model' in r && typeof r.model === 'string' ? r.model : await $.session.model()
  if (!r.isAnswered)
    return {
      engine: 'main',
      model,
      ms,
      usage,
      error: r.reason === 'nothing-to-fork' ? null : `main: ${r.reason}`,
      isSkipped: false,
      isAnswered: false,
      text: null,
    }
  return { engine: 'main', model, ms, usage, error: null, isSkipped: false, isAnswered: true, text: r.text }
}

/** Haiku, over a digest of the latest messages. */
async function askHaiku($: $, ts: Task[], finalReply?: string): Promise<Call> {
  const none = (error: string | null): Call => ({
    engine: 'haiku',
    model: smallModel,
    ms: 0,
    error,
    isSkipped: false,
    isAnswered: false,
    text: null,
  })
  const messages = await $.session.messages({ as: 'api', last: 40 })
  if ('deny' in messages) return none('haiku: cannot read the conversation')
  if (messages.length === 0) return none(null)
  const started = await $.clock.now()
  const r = await $.model.complete({
    model: smallModel,
    prompt: syncPrompt(ts, finalReply, digest(messages)),
    maxTokens: 2000,
  })
  const ms = (await $.clock.now()) - started
  const model = 'model' in r && typeof r.model === 'string' ? r.model : smallModel
  if (!r.isAnswered) return { ...none(`haiku: ${r.reason}`), model, ms, usage: r.usage }
  return { engine: 'haiku', model, ms, usage: r.usage, error: null, isSkipped: false, isAnswered: true, text: r.text }
}

const skipped = (): Call => ({
  engine: 'main',
  model: 'main',
  ms: 0,
  error: null,
  isSkipped: true,
  isAnswered: false,
  text: null,
})

/** A call whose answer does not parse counts as an error. */
const checked = (c: Call): Call =>
  c.isAnswered && !parseSync(c.text ?? '') ? { ...c, error: `${c.engine}: unreadable answer` } : c

/**
 * The calls one strategy makes for one sync. The main model is asked only
 * while the conversation's cache is warm (a manual sync excepted), so the
 * tracker never pays to cache the conversation again: main then skips the
 * sync, and mix asks Haiku instead.
 *
 * Mix asks Haiku for the plan and progress, and the main model once, at the
 * turn's end, to correct the list: by then the main thread's requests have
 * cached the conversation, where a fork at the turn's first tool call paid for
 * ~15k uncached tokens.
 */
async function askFor($: $, strategy: Mode, reason: Reason, ts: Task[], isWarm: boolean, finalReply?: string) {
  const calls: Call[] = []
  const canMain = isWarm || reason === 'manual'
  const wantsMain = strategy === 'main' || (strategy === 'mix' && (reason === 'final' || reason === 'manual'))
  if (wantsMain && canMain) calls.push(checked(await askMain($, ts, finalReply)))
  else if (strategy === 'main') calls.push(skipped())
  else {
    calls.push(checked(await askHaiku($, ts, finalReply)))
    // Mix falls back to the main model when Haiku gives nothing usable.
    const first = calls[0]
    if (strategy === 'mix' && first?.error && canMain) calls.push(checked(await askMain($, ts, finalReply)))
  }
  const last = calls.findLast(c => c.isAnswered && !c.error)
  return { calls, answer: last ? parseSync(last.text ?? '') : null }
}

async function runSync($: $, reason: Reason, finalReply?: string) {
  const tracker = await read($, trackerAtom)
  if (tracker.isPaused) return
  const isWarm = await isCacheWarm($)
  lastSync = await $.clock.now()
  toolsSinceSync = 0
  const cmp = await read($, compareAtom)
  if (cmp.isOn) return runCompare($, cmp, reason, isWarm, finalReply)

  const ts = await read($, tasksAtom)
  const { calls, answer } = await askFor($, tracker.mode, reason, ts, isWarm, finalReply)
  await setTracker($, t => {
    let next = { ...t, lastError: calls.findLast(c => c.error)?.error ?? null }
    for (const c of calls) {
      next = { ...next, [c.engine]: addSpend(next[c.engine], c) }
      if (!c.isSkipped) next.lastMs = c.ms
    }
    return answer ? { ...next, lastError: null } : next
  })
  if (answer) await save($, cur => markNew(cur, mergeSync(cur, answer, newId), isAway()))
}

/** One sync of a comparison: each strategy updates its own list. */
async function runCompare($: $, cmp: Compare, reason: Reason, isWarm: boolean, finalReply?: string) {
  const at = await $.clock.now()
  const results = await Promise.all(
    cmp.order.map(async strategy => ({
      strategy,
      ...(await askFor($, strategy, reason, cmp.lists[strategy], isWarm, finalReply)),
    })),
  )
  const next = await update($, compareAtom, c => {
    const lists = { ...c.lists }
    const spend = { ...c.spend }
    const log = [...c.log]
    for (const { strategy, calls, answer } of results) {
      for (const call of calls) {
        spend[strategy] = addSpend(spend[strategy], call)
        log.push(entryOf(call, strategy, reason, at))
      }
      if (answer) lists[strategy] = rollup(mergeSync(lists[strategy], answer, newId))
    }
    return { ...c, lists, spend, log: log.slice(-500) }
  })
  await saveCompare($, next)
}

/** Each comparison is kept on disk, for the report across sessions. */
async function saveCompare($: $, c: Compare) {
  try {
    const dir = await compareDir($)
    if (!dir) return
    const id = await $.session.id()
    await $.fs.write(`${dir}/${id}-${c.startedAt}.json`, JSON.stringify(c, null, 2))
  } catch {
    // The comparison stays in the pane.
  }
}

async function compareDir($: $) {
  const home = await $.env.get('HOME')
  return home ? `${home}/.claude/task-pane/compare` : null
}

async function compareReport($: $) {
  const dir = await compareDir($)
  if (!dir || !(await $.fs.exists(dir))) return report([])
  const saved: Compare[] = []
  for (const f of await $.fs.list(dir)) {
    if (f.kind !== 'file' || !f.name.endsWith('.json')) continue
    try {
      saved.push(JSON.parse(await $.fs.read(`${dir}/${f.name}`)) as Compare)
    } catch {
      // A file that does not parse is left out.
    }
  }
  return report(saved)
}

async function vote($: $, label: string) {
  const i = LABELS.indexOf(label.toUpperCase() as (typeof LABELS)[number])
  const cmp = await read($, compareAtom)
  const pick = cmp.order[i]
  if (!cmp.isOn || !pick) return { text: 'Vote with /taskpane vote A, B or C while a comparison runs.' }
  const at = await $.clock.now()
  const next = await update($, compareAtom, c => ({ ...c, votes: [...c.votes, { at, pick }], isRevealed: true }))
  await saveCompare($, next)
  const names = next.order.map((m, k) => `${LABELS[k]} was ${m}`).join(', ')
  return { text: `Voted ${label.toUpperCase()} (${pick}). ${names}. Keep going and vote again later if you like.` }
}

async function compareCommand($: $, value: string | undefined) {
  if (value === 'report') return { text: await compareReport($) }
  if (value === 'off') {
    const next = await update($, compareAtom, c => ({ ...c, isOn: false }))
    await saveCompare($, next)
    return {
      text: 'Comparison ended and saved; the live list tracks again. /taskpane compare report sums every comparison.',
    }
  }
  const ts = await read($, tasksAtom)
  const next = await update($, compareAtom, () => startCompare(ts, Date.now(), Math.random))
  await saveCompare($, next)
  hasOpened = true
  await $.ui.open({ id: PANE, title: TITLE })
  return {
    text:
      'Blind comparison on: lists A, B and C are main, haiku and mix in a random order, each starting from your current list. ' +
      'Each sync now asks all three (up to two main-model calls and two Haiku calls), and the live list waits until you end it. ' +
      'Vote with /taskpane vote A|B|C; /taskpane compare off ends it.',
  }
}

function sync($: $, reason: Reason, finalReply?: string) {
  if (isSyncing) {
    // A turn's end outranks a plan, which outranks progress (dropped).
    if (reason === 'final' || (reason !== 'progress' && queued?.reason !== 'final')) queued = { reason, finalReply }
    return
  }
  isSyncing = true
  isFirstOfTurn = false
  // A headless run waits (up to 30 s) for the sync before it exits.
  let settle = () => {}
  void $.session.waitUntil(new Promise<void>(resolve => (settle = resolve)))
  $.clock.after(0, () => {
    runSync($, reason, finalReply)
      .catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        await setTracker($, t => ({ ...t, lastError: `tracker: ${message}` }))
      })
      .finally(() => {
        isSyncing = false
        const next = queued
        queued = null
        // Queue the next sync before releasing this one, so a headless run waits for both.
        if (next) sync($, next.reason, next.finalReply)
        settle()
      })
  })
}

async function maybeSync($: $) {
  if (isSyncing) return
  if (isFirstOfTurn) return sync($, 'plan')
  const now = await $.clock.now()
  if (toolsSinceSync >= SYNC_EVERY_TOOLS && now - lastSync >= SYNC_EVERY_MS) sync($, 'progress')
}

async function setMode($: $, mode: Mode) {
  await setTracker($, t => ({ ...t, mode }))
  await $.store.set('mode', mode)
}

/** The dev line: context, cache, and what the tracker has cost (estimates). */
/** The tracker's estimated cost, its share of the session's, and its last call. */
async function costText($: $, tracker: Tracker, cmp: Compare) {
  const u = await $.session.usage()
  const spends = cmp.isOn ? cmp.order.map(m => cmp.spend[m]) : [tracker.main, tracker.haiku]
  const total = spends.reduce((n, x) => n + x.usd, 0)
  const isPriced = spends.every(x => x.isPriced)
  const runs = cmp.isOn
    ? ''
    : (['main', 'haiku'] as const)
        .filter(m => tracker[m].runs)
        .map(m => `${m} ${tracker[m].runs}× ≈${usd(tracker[m].usd, tracker[m].isPriced)} · `)
        .join('')
  const session = u.cost?.usd
  const share = session ? ` = ${Math.round((total / session) * 100)}% of session ≈${usd(session)}` : ''
  const last = tracker.lastMs === null ? '-' : `${(tracker.lastMs / 1000).toFixed(1)}s`
  return `${runs}tracker ≈${usd(total, isPriced)}${share} · last ${last}`
}

/** The context window and the prompt cache, and the checks skipped while it was cold. */
async function cacheText($: $, tracker: Tracker, cmp: Compare) {
  const u = await $.session.usage()
  const now = await $.clock.now()
  const c = u.context
  const ctx = `ctx ${c.tokens === undefined ? '?' : kTokens(c.tokens)}/${kTokens(c.window)}${c.percent === undefined ? '' : ` ${Math.round(c.percent)}%`}`
  const pc = u.promptCache
  const cache = !pc
    ? 'cache ?'
    : pc.isWarm
      ? `cache warm${pc.expiresAt ? ` ${Math.max(0, Math.round((pc.expiresAt - now) / 1000))}s left` : ''} (${pc.ttl})`
      : 'cache cold'
  const spends = cmp.isOn ? cmp.order.map(m => cmp.spend[m]) : [tracker.main, tracker.haiku]
  const cold = spends.reduce((n, x) => n + x.skippedCold, 0)
  // Only the main model's checks wait for a warm cache, so only main, mix and
  // a comparison can skip one.
  const usesMain = cmp.isOn || tracker.mode !== 'haiku'
  const skips = usesMain ? ` · ${cold} main-model check${cold === 1 ? '' : 's'} skipped (cache cold)` : ''
  // Read while drawing, so the pane redraws as the window gains or loses focus.
  const live = (await $.state.get({ plugin: 'engine', key: 'focus' })).value ?? 'unknown'
  return `${ctx} · ${cache}${skips} · window ${live} · new = ${isRex ? 'unreplied turn or other tab (Rex)' : hasSeenBlur ? 'added while away' : 'since your last message'}`
}

/** `on`, `off`, or nothing to flip; the choice is kept across sessions. */
async function toggle($: $, key: 'showCost' | 'showCache', value: string | undefined) {
  const t = await setTracker($, x => ({ ...x, [key]: value === 'on' ? true : value === 'off' ? false : !x[key] }))
  await $.store.set(key, t[key])
  return t[key]
}

/**
 * `/taskpane keys`: lists the bindings; `keys <action> <key>[,<key>]` sets an
 * action's keys (taking them off any other action); `keys <action> default`
 * or `keys reset` puts the defaults back. Kept across sessions.
 */
async function keysCommand($: $, words: string[]) {
  const tracker = await read($, trackerAtom)
  const mac = platform === 'macos'
  const save = async (keys: Record<string, string[]>) => {
    await setTracker($, t => ({ ...t, keys }))
    await $.store.set('keys', keys)
  }
  const [action = '', ...rest] = words
  if (!action) {
    const km = keyMap(tracker.keys)
    const lines = (Object.keys(KEY_ACTIONS) as KeyAction[]).map(
      a =>
        `${a.padEnd(13)} ${(km[a].map(k => keyLabel(k, mac)).join(', ') || '(none)').padEnd(24)} ${KEY_ACTIONS[a].what}${tracker.keys[a] ? ' (yours)' : ''}`,
    )
    return {
      text: [
        'Task pane keys:',
        ...lines,
        '',
        'Change one with /taskpane keys <action> <key>[,<key>], e.g. /taskpane keys next N or /taskpane keys reorder-up ctrl+up,K.',
        'Put one back with /taskpane keys <action> default, or all with /taskpane keys reset.',
      ].join('\n'),
    }
  }
  if (action === 'reset') {
    await save({})
    return { text: 'Task pane keys are back to the defaults.' }
  }
  if (!isKeyAction(action)) return { text: `No action "${action}". Run /taskpane keys to see them.` }
  const spec = rest.join(' ')
  if (!spec) return { text: 'Name the key too, e.g. /taskpane keys next N.' }
  if (spec === 'default') {
    await save(rebind(tracker.keys, action, []).overrides)
    return { text: `${action} is back to ${KEY_ACTIONS[action].keys.map(k => keyLabel(k, mac)).join(', ')}.` }
  }
  // Commas separate keys; a chord's space stays inside one.
  const parsed = spec.split(',').map(s => normKey(s))
  const bad = parsed.find(p => 'error' in p)
  if (bad && 'error' in bad) return { text: `Not set: ${bad.error}.` }
  const keys = parsed.flatMap(p => ('key' in p ? [p.key] : []))
  if (action === 'open' ? keys.some(k => !k.includes(' ') && !k.includes('+')) : keys.some(k => k.includes(' ')))
    return {
      text:
        action === 'open'
          ? 'From the prompt, use a chord like ctrl+x t or a key with ctrl or alt: a plain key would type into the prompt.'
          : 'A two-key chord only works for open, at the prompt.',
    }
  const r = rebind(tracker.keys, action, keys)
  await save(r.overrides)
  const shown = keys.map(k => keyLabel(k, mac)).join(', ')
  const moved = r.moved.map(([k, a]) => `${keyLabel(k, mac)} no longer does ${a}`)
  const note = action === 'open' ? ' If something else already uses it, that wins and this does nothing.' : ''
  return { text: `${action} is now ${shown}.${moved.length ? ` ${moved.join('; ')}.` : ''}${note}` }
}

async function runCommand($: $, arg: string) {
  const [word = '', value] = arg.trim().split(/\s+/)
  if (word === 'take' || word === 'give') return { text: await moveCommand($, word, value) }
  if (word === 'compare') return compareCommand($, value)
  if (word === 'vote') return vote($, value ?? '')
  if (word === 'keys') return keysCommand($, arg.trim().split(/\s+/).slice(1))
  if (word === 'cost') {
    const isOn = await toggle($, 'showCost', value)
    return { text: isOn ? 'Showing the tracker cost (estimated from list prices).' : 'Tracker cost hidden.' }
  }
  if (word === 'cache') {
    const isOn = await toggle($, 'showCache', value)
    return { text: isOn ? 'Showing the context window and prompt cache.' : 'Context and cache hidden.' }
  }
  if (word === 'mode') {
    if (isMode(value)) {
      await setMode($, value)
      return { text: `Task tracker mode: ${value}.` }
    }
    const t = await read($, trackerAtom)
    return { text: `Task tracker mode: ${t.mode}. Choose with /taskpane mode main | haiku | mix.` }
  }
  switch (word) {
    case 'pause':
      await setTracker($, t => ({ ...t, isPaused: true }))
      return { text: 'Task tracking paused. The pane stays; your edits still reach the agent.' }
    case 'resume':
      await setTracker($, t => ({ ...t, isPaused: false }))
      return { text: 'Task tracking resumed.' }
    case 'sync':
      sync($, 'manual')
      return { text: 'Asking the tracker for the task list now.' }
    case 'clear':
      await save($, () => [])
      return { text: 'Task list cleared.' }
    case 'hide':
    case 'close':
      hasOpened = true
      await $.ui.close({ id: PANE })
      return { text: 'Task pane hidden. /taskpane brings it back.' }
    default: {
      hasOpened = true
      // /taskpane alone toggles: hides an open pane, shows a hidden one.
      const isOpen = (await $.ui.panes()).some(p => p.id === PANE)
      if (word === '' && isOpen) {
        await $.ui.close({ id: PANE })
        return { text: 'Task pane hidden. /taskpane brings it back.' }
      }
      await openFocused($)
      return { text: 'Task pane shown.' }
    }
  }
}

export const register: Register = on => {
  // --- Events -------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    isCommandRegistered = false
    await registerCommand($)
    smallModel = (await $.env.get('TASK_PANE_MODEL')) || 'haiku'
    // Benchmarks: TASK_PANE_COMPARE=1 starts a comparison, TASK_PANE_COMPARE_MODES
    // limits it (e.g. mix,haiku), TASK_PANE_LABEL names it in the saved file.
    if ((await $.env.get('TASK_PANE_COMPARE')) === '1') {
      const label = (await $.env.get('TASK_PANE_LABEL')) ?? null
      const only = ((await $.env.get('TASK_PANE_COMPARE_MODES')) ?? '').split(',').filter(isMode)
      await update($, compareAtom, () => startCompare([], Date.now(), Math.random, label, only.length ? only : MODES))
    }
    focus = (await $.state.get({ plugin: 'engine', key: 'focus' })).value ?? 'unknown'
    isRex = Boolean(await $.env.get('REX_BLOCK'))
    focusLogPath = (await $.env.get('TASK_PANE_FOCUS_LOG')) || null
    const saved = await $.store.get('mode')
    if (isMode(saved)) await setTracker($, t => ({ ...t, mode: saved }))
    const [showCost, showCache, hideDone] = [
      await $.store.get('showCost'),
      await $.store.get('showCache'),
      await $.store.get('hideDone'),
    ]
    const keys = await $.store.get('keys')
    await setTracker($, t => ({
      ...t,
      showCost: showCost === true,
      showCache: showCache === true,
      hideDone: hideDone === true,
      keys: isKeyOverrides(keys) ? keys : {},
    }))
    platform = await $.session.info().then(
      i => i.platform ?? 'unknown',
      () => 'unknown',
    )
    // Edits made in the terminal pane: checked once a second.
    $.clock.every(1000, () => {
      if (isSharing) return
      void pullShared($).then(
        isChanged => (isChanged ? read($, tasksAtom).then(ts => mirror($, ts)) : undefined),
        () => {},
      )
    })
    const ts = await read($, tasksAtom)
    if (ts.length > 0) {
      hasOpened = true
      void $.ui.open({ id: PANE, title: TITLE })
    } else
      // Then the shared file, even for an empty list, so the terminal pane can see this session.
      void carryOver($)
        .catch(() => {})
        .then(() => read($, tasksAtom).then(ts => mirror($, ts)))
        .catch(() => {})
    return next(e)
  })

  on('command.run', { command: 'taskpane' }, async ($, e) => runCommand($, e.args))

  // A paste never reaches a pane's keys: the terminal sends it to the prompt.
  // While the pane's editor is open, it goes into the editor instead, and the
  // pane takes the keys back.
  on('prompt.edit', async ($, e, next) => {
    if (!listMode.isEditing || e.key || !e.inputText || e.start !== e.end) return next(e)
    const text = e.inputText
    await update($, pressAtom, p => ({ seq: p.seq + 1, key: { key: 'paste', text } }))
    void openFocused($)
    return { text: e.text, cursor: e.cursor }
  })

  on('prompt.submit', async ($, e, next) => {
    void registerCommand($).catch(() => {})
    isFirstOfTurn = true
    toolsThisTurn = 0
    // Replying means the person has seen the list. Never holds up the prompt.
    void dropNewMarks($).catch(() => {})
    // A draft still set aside joins what is being sent rather than vanishing.
    const aside = setAside
    setAside = null
    return next(aside ? { ...e, text: `${aside}${e.text}` } : e)
  })

  // ctrl+x t at the prompt jumps into the pane (Escape comes back). It only
  // fires while nothing else binds that chord: a bound key arrives with `action`.
  on('ui.key', async ($, e, next) => {
    // Escape mid-typing drops the edit as the pane lets go (and goes on below).
    if (e.component === 'Pane' && e.requestId === PANE && e.action === 'abovePrompt:leave' && listMode.isEditing)
      await update($, pressAtom, p => ({ seq: p.seq + 1, key: { key: 'escape' } }))
    if (e.component === 'Pane' && e.requestId === PANE && e.action === 'abovePrompt:leave' && picker)
      await closePicker($)
    // A key at the pane itself: on the terminal a docked pane's list gets no
    // keys of its own, so the ones it uses are handed to it here. Others go on
    // (text the pane has no use for goes to the prompt). Keys the engine gives
    // a pane action of its own (the arrows scroll it, Enter presses) are the
    // list's here too; Escape still leaves.
    if (e.component === 'Pane' && e.requestId === PANE && e.action !== 'abovePrompt:leave') {
      const km = keyMap((await read($, trackerAtom)).keys)
      const isUsed =
        listMode.isEditing ||
        listMode.isClearing ||
        picker !== null ||
        Object.values(km).some(specs => specs.some(spec => keyMatches(spec, e)))
      if (!isUsed) return next(e)
      const key: PressedKey = {
        key: e.key,
        ...(e.ctrl ? { ctrl: true } : {}),
        ...(e.shift ? { shift: true } : {}),
        ...(e.meta ? { meta: true } : {}),
      }
      await update($, pressAtom, p => ({ seq: p.seq + 1, key }))
      return {}
    }
    const pressed = [e.ctrl ? 'ctrl' : '', e.meta ? 'alt' : '', e.shift && e.key.length > 1 ? 'shift' : '', e.key]
      .filter(Boolean)
      .join('+')
    const open = keyMap((await read($, trackerAtom)).keys).open
    const isOpen = e.component === 'Prompt' && !e.action && (open.includes(e.key) || open.includes(pressed))
    // Back at the prompt (Escape out of the pane, or any other key there):
    // the draft set aside on the way in comes back, ahead of anything typed.
    if (setAside !== null && !isOpen && (e.component === 'Prompt' || e.action === 'abovePrompt:leave')) {
      const result = await next(e)
      await restoreDraft($)
      return result
    }
    if (!isOpen) return next(e)
    await enterPane($)
    return {}
  })

  on('state.set', { plugin: 'engine', key: 'focus' }, async ($, e, next) => {
    const result = await next(e)
    const was = focus
    focus = e.value ?? 'unknown'
    if (focus === 'blurred') hasSeenBlur = true
    if (focusLogPath) {
      focusLog = [...focusLog, `${new Date().toISOString()} ${was} -> ${focus}`].slice(-200)
      await $.fs.write(focusLogPath, `${focusLog.join('\n')}\n`).catch(() => {})
    }
    // Leaving after a look: what was new has been seen.
    if (isLookOver(was, focus)) await dropNewMarks($).catch(() => {})
    return result
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    toolsSinceSync += 1
    toolsThisTurn += 1
    await maybeSync($)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) return result
    // A turn that used tools, or one that ends with a written plan (adjusted as the person answers).
    if (toolsThisTurn > 0 || looksLikePlan(e.answer)) sync($, 'final', e.answer)
    toolsThisTurn = 0
    return result
  })

  on('ui.message', async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    // The list sends a batch per key or click; older lists sent one op.
    const d = e.data as { op?: unknown; ops?: unknown } | null
    const items: unknown[] = d?.op === 'batch' && Array.isArray(d.ops) ? d.ops : [e.data]
    for (const item of items) {
      const m = item as { op?: unknown; isEditing?: unknown; isClearing?: unknown } | null
      if (m?.op === 'mode') listMode = { isEditing: m.isEditing === true, isClearing: m.isClearing === true }
      if (m?.op === 'focusPane') await enterPane($)
      if (m?.op === 'handoff') await openPicker($)
      if (m?.op === 'handoffPick') await pickFromPicker($, Number((item as { n?: unknown }).n))
      if (m?.op === 'handoffCancel') await closePicker($)
      const op = parseOp(item)
      if (op) await handleOp($, op)
    }
    const tracker = await read($, trackerAtom)
    return {
      props: {
        rows: rows(await read($, tasksAtom), false, tracker.hideDone),
        empty: EMPTY,
        keys: keyMap(tracker.keys),
        press: await read($, pressAtom),
        picker: pickerProps(),
      },
    }
  })

  // --- Drawing ------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ts = await read($, tasksAtom)
    const tracker = await read($, trackerAtom)
    const done = ts.filter(t => t.status === 'done').length
    const cols = e.props.bodyColumns
    const bodyRows = e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 20
    const cmp = await read($, compareAtom)
    const isAllDone = ts.length > 0 && done === ts.length
    const newCount = ts.filter(t => t.isNew).length
    const barWidth = Math.max(0, Math.min(24, cols - 32))
    const filled = ts.length ? Math.round((done / ts.length) * barWidth) : 0
    const trackerText = tracker.isPaused
      ? 'tracking paused'
      : cmp.isOn
        ? 'comparing: the live list waits'
        : `tracking: ${tracker.mode}`
    const details = [
      tracker.showCost ? await costText($, tracker, cmp) : null,
      tracker.showCache ? await cacheText($, tracker, cmp) : null,
    ].filter(Boolean)
    const dev = details.length ? details.join(' · ') : null
    // While the pane has the keyboard its badge lights up and the keys show;
    // otherwise one hint says how to get in.
    const isFocused = e.props.isFocused === true
    const mac = platform === 'macos'
    const km = keyMap(tracker.keys)
    const one = (a: KeyAction) => keyLabel(km[a][0] ?? '', mac)
    const two = (a: KeyAction, b: KeyAction) => pairLabel(km[a][0], km[b][0], mac)
    const all: [string, string][] = [
      [two('up', 'down'), 'move'],
      [two('top', 'bottom'), 'first/last'],
      [two('reorder-up', 'reorder-down'), 'reorder'],
      [two('lift', 'nest'), 'nest'],
      [one('check'), 'check'],
      [one('edit'), 'edit'],
      [two('add', 'add-sub'), 'add'],
      [one('delete'), 'delete'],
      [one('next'), 'do next'],
      [one('current'), 'current'],
      [one('hide-done'), tracker.hideDone ? 'show done' : 'hide done'],
      [one('copy'), 'copy'],
      [one('send'), 'send now'],
      [one('undo'), 'undo'],
      [one('clear'), 'clear'],
      [one('handoff'), ts.some(t => t.status !== 'done') ? 'give to an agent' : 'take a list'],
      ['esc', 'back'],
    ]
    const keys: [string, string][] = !isFocused
      ? [[km.open[0] ?? ENTER_CHORD, 'or a click to use the keys below']]
      : (cols >= 60 ? all : [all[0]!, all[2]!, all[4]!, all[5]!, all[8]!, all[16]!]).filter(([k]) => k)
    const helpRows = Math.max(
      1,
      Math.ceil(keys.reduce((n, [key, what]) => n + key.length + what.length + 4, 0) / Math.max(20, cols)),
    )

    // Every color is a theme key, so the pane follows the person's theme.
    const { Box, Text } = $.ui.resolve(e)
    const hiddenDone = tracker.hideDone ? done : 0
    const header = (
      <Box flexDirection="row">
        {isFocused ? (
          <Text color="claude" inverse bold>
            {' TASKS '}
          </Text>
        ) : (
          <Text color="subtle">{' tasks '}</Text>
        )}
        <Text> </Text>
        <Text color={isAllDone ? 'success' : 'claude'} bold>
          {ts.length ? `${done}/${ts.length}` : 'No tasks'}
        </Text>
        {ts.length && barWidth ? <Text> </Text> : null}
        {ts.length && barWidth ? <Text color="success">{'━'.repeat(filled)}</Text> : null}
        {ts.length && barWidth ? <Text color="subtle">{'━'.repeat(barWidth - filled)}</Text> : null}
        {hiddenDone ? (
          <Text color="subtle">
            {'  '}
            {hiddenDone} done hidden
          </Text>
        ) : null}
        {newCount ? (
          <Text color="suggestion" bold>
            {'  '}
            {newCount} new
          </Text>
        ) : null}
        <Text color={tracker.isPaused ? 'warning' : 'subtle'} wrap="truncate-end">
          {'  '}
          {trackerText}
        </Text>
      </Box>
    )
    const error = tracker.lastError ? (
      <Text color="error" wrap="truncate-end">
        {tracker.lastError}
      </Text>
    ) : null
    // Wraps rather than cutting off; the list gives up the rows it takes.
    const devLine = dev ? (
      <Text color="suggestion" wrap="wrap">
        {dev}
      </Text>
    ) : null
    const devRows = dev ? Math.max(1, Math.ceil(dev.length / Math.max(20, cols))) : 0

    if (cmp.isOn) {
      const { Button } = $.ui.resolve(e)
      const isWide = cols >= 120
      const width = isWide ? Math.floor((cols - 2) / 3) : cols
      const mark = { done: '✔', active: '▶', pending: '○' } as const
      const markColor = { done: 'success', active: 'claude', pending: 'subtle' } as const
      return (
        <Box flexDirection="column">
          <Text color="claude" bold>
            Blind comparison
          </Text>
          <Text color="subtle" wrap="truncate-end">
            {cmp.votes.length} vote{cmp.votes.length === 1 ? '' : 's'} · press best under the list you like, or
            /taskpane vote A|B|C · /taskpane compare off ends it
          </Text>
          {devLine}
          <Box flexDirection={isWide ? 'row' : 'column'}>
            {cmp.order.map((m, i) => {
              const label = LABELS[i] ?? '?'
              const sp = cmp.spend[m]
              const avg = sp.runs ? `${(sp.ms / sp.runs / 1000).toFixed(1)}s` : '-'
              const title = cmp.isRevealed
                ? `${label} · ${m} · ${sp.runs}× ≈${usd(sp.usd, sp.isPriced)} · ${avg}${sp.skippedCold ? ` · ${sp.skippedCold} cold` : ''}${sp.errors ? ` · ${sp.errors} err` : ''}`
                : `List ${label}`
              const list = rows(cmp.lists[m], true)
              return (
                <Box
                  key={m}
                  flexDirection="column"
                  width={width}
                  paddingRight={isWide ? 1 : 0}
                  paddingBottom={isWide ? 0 : 1}
                >
                  <Box flexDirection="row">
                    <Text color="claude" bold wrap="truncate-end">
                      {title}{' '}
                    </Text>
                    <Button key={`vote-${label}`} plain label="best" onPress={() => vote($, label)} />
                  </Box>
                  {list.length === 0 ? <Text color="subtle">(no tasks yet)</Text> : null}
                  {list.map(r => (
                    <Box key={`${m}-${r.id}`} flexDirection="row">
                      <Text color={markColor[r.status]}>
                        {'  '.repeat(r.depth)}
                        {mark[r.status]}{' '}
                      </Text>
                      <Text
                        color={r.status === 'done' ? 'inactive' : 'text'}
                        strikethrough={r.status === 'done'}
                        wrap="truncate-end"
                      >
                        {r.text}
                      </Text>
                    </Box>
                  ))}
                </Box>
              )
            })}
          </Box>
        </Box>
      )
    }

    if (e.surface === 'terminal' || e.surface === 'desktop') {
      const { Client } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          {header}
          {error}
          {devLine}
          <Client
            key="list"
            module="./list.tsx"
            props={{
              rows: rows(ts, false, tracker.hideDone),
              empty: EMPTY,
              keys: keyMap(tracker.keys),
              press: await read($, pressAtom),
              picker: pickerProps(),
            }}
            height={Math.max(3, bodyRows - 1 - helpRows - (tracker.lastError ? 1 : 0) - devRows)}
            autoFocus
          />
          <Box flexDirection="row" flexWrap="wrap">
            {keys.map(([key, what], i) => (
              <Box key={key} flexDirection="row">
                <Text color="suggestion">{key}</Text>
                <Text color="subtle">
                  {' '}
                  {what}
                  {i < keys.length - 1 ? ' · ' : ''}
                </Text>
              </Box>
            ))}
          </Box>
        </Box>
      )
    }

    // VS Code and the mobile apps draw no surface modules: buttons instead.
    const { Button, Input } = $.ui.resolve(e)
    const mark = { done: '✔', active: '▶', pending: '○' } as const
    const markColor = { done: 'success', active: 'claude', pending: 'subtle' } as const
    return (
      <Box flexDirection="column">
        {header}
        {error}
        {devLine}
        {rows(ts).map(r => (
          <Box key={r.id} flexDirection="row">
            <Text>{'  '.repeat(r.depth)}</Text>
            <Button
              key={`c-${r.id}`}
              plain
              label={mark[r.status]}
              onPress={() => handleOp($, { op: 'toggle', id: r.id })}
            />
            <Text
              color={r.status === 'done' ? 'inactive' : r.status === 'active' ? markColor.active : 'text'}
              bold={r.status === 'active'}
              strikethrough={r.status === 'done'}
            >
              {' '}
              {r.text}{' '}
            </Text>
            <Button key={`u-${r.id}`} plain label="↑" onPress={() => handleOp($, { op: 'up', id: r.id })} />
            <Button key={`d-${r.id}`} plain label="↓" onPress={() => handleOp($, { op: 'down', id: r.id })} />
            <Button key={`x-${r.id}`} plain label="✕" onPress={() => handleOp($, { op: 'delete', id: r.id })} />
          </Box>
        ))}
        <Input
          key="add"
          placeholder="Add a task"
          submitLabel="add"
          onSubmit={(value: string) => handleOp($, { op: 'add', text: value, after: null, asChild: false })}
        />
      </Box>
    )
  })

  // One quiet line above the prompt while the pane is out of sight.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const ts = await read($, tasksAtom)
    if (ts.length === 0 || e.props.hasSurvey) return next(e)
    const panes = await $.ui.panes()
    if (panes.some(p => p.id === PANE && p.isShown && p.isPlaced)) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const done = ts.filter(t => t.status === 'done').length
    const now = ts.find(t => t.status === 'active') ?? ts.find(t => t.status === 'pending')
    const fresh = ts.filter(t => t.isNew).length
    return (
      <Box flexDirection="row">
        <Text color={done === ts.length ? 'success' : 'claude'} bold>
          Tasks {done}/{ts.length}
        </Text>
        {fresh ? (
          <Text color="suggestion" bold>
            {' · '}
            {fresh} new
          </Text>
        ) : null}
        {now ? (
          <Text color="subtle" wrap="truncate-end">
            {' · '}
            {now.status === 'active' ? 'now' : 'next'}:{' '}
          </Text>
        ) : null}
        {now ? (
          <Text color="text" wrap="truncate-end">
            {now.text}{' '}
          </Text>
        ) : null}
        <Button key="open" label="open" plain onPress={() => runCommand($, 'show')} />
        <Text color="subtle"> {keyMap((await read($, trackerAtom)).keys).open[0] ?? ''}</Text>
      </Box>
    )
  })
}
