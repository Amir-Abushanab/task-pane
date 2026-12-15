// Pure list logic: no `$`, so the tests can drive it directly.
import type { Op, Row, Status, Task } from './types.ts'

export const MAX_TASKS = 200
const MAX_TEXT = 120

export const isStatus = (v: unknown): v is Status => v === 'pending' || v === 'active' || v === 'done'

export const cleanText = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) : ''

export const sameText = (a: string, b: string) => {
  const n = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  return n(a) === n(b)
}

/** Depth-first order, so every task's subtree sits right after it. */
export function normalize(ts: readonly Task[]): Task[] {
  const ids = new Set(ts.map(t => t.id))
  const fixed = ts.map(t => (t.parent !== null && !ids.has(t.parent) ? { ...t, parent: null } : t))
  const out: Task[] = []
  const seen = new Set<string>()
  const walk = (parent: string | null) => {
    for (const t of fixed) {
      if (t.parent === parent && !seen.has(t.id)) {
        seen.add(t.id)
        out.push(t)
        walk(t.id)
      }
    }
  }
  walk(null)
  // A cycle leaves tasks unreached: lift each to the top level.
  for (const t of fixed) {
    if (!seen.has(t.id)) {
      seen.add(t.id)
      out.push({ ...t, parent: null })
      walk(t.id)
    }
  }
  return out
}

/** End (exclusive) of the subtree starting at `i` in a normalized list. */
function blockEnd(ts: readonly Task[], i: number): number {
  const first = ts[i]
  if (!first) return i
  const inside = new Set([first.id])
  let j = i + 1
  for (let t = ts[j]; t && t.parent !== null && inside.has(t.parent); t = ts[++j]) inside.add(t.id)
  return j
}

const siblings = (ts: readonly Task[], t: Task) => ts.filter(s => s.parent === t.parent)

function moveBlock(ts0: readonly Task[], id: string, anchorId: string, pos: 'before' | 'after' | 'child'): Task[] {
  const ts = normalize(ts0)
  const i = ts.findIndex(t => t.id === id)
  if (i < 0) return ts
  const end = blockEnd(ts, i)
  const block = ts.slice(i, end)
  const head = block[0]
  if (!head || block.some(t => t.id === anchorId)) return ts
  const rest = [...ts.slice(0, i), ...ts.slice(end)]
  const a = rest.findIndex(t => t.id === anchorId)
  const anchor = rest[a]
  if (!anchor) return ts
  const parent = pos === 'child' ? anchor.id : anchor.parent
  const at = pos === 'before' ? a : blockEnd(rest, a)
  if (pos === 'child' && anchor.isCollapsed) rest[a] = { ...anchor, isCollapsed: false }
  const moved = [{ ...head, parent }, ...block.slice(1)]
  return normalize([...rest.slice(0, at), ...moved, ...rest.slice(at)])
}

function removeBlock(ts0: readonly Task[], id: string): Task[] {
  const ts = normalize(ts0)
  const i = ts.findIndex(t => t.id === id)
  return i < 0 ? ts : [...ts.slice(0, i), ...ts.slice(blockEnd(ts, i))]
}

function insertTask(ts0: readonly Task[], task: Task, after: string | null): Task[] {
  const ts = normalize(ts0)
  const anchor = after ?? task.parent
  const i = anchor === null ? -1 : ts.findIndex(t => t.id === anchor)
  const at = i < 0 ? ts.length : blockEnd(ts, i)
  return normalize([...ts.slice(0, at), task, ...ts.slice(at)])
}

/** The list as a Markdown checklist, subtasks indented. */
export function toMarkdown(ts0: readonly Task[]): string {
  const ts = normalize(ts0)
  const depth = new Map<string, number>()
  return ts
    .map(t => {
      const d = t.parent === null ? 0 : (depth.get(t.parent) ?? 0) + 1
      depth.set(t.id, d)
      return `${'  '.repeat(d)}- [${t.status === 'done' ? 'x' : ' '}] ${t.text}`
    })
    .join('\n')
}

/** The rows to draw: collapsed subtrees hidden unless `isAll`; finished tasks hidden with `hideDone`. */
export function rows(ts0: readonly Task[], isAll = false, hideDone = false): Row[] {
  const ts = normalize(ts0)
  const out: Row[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const t of ts) {
      if (t.parent !== parent) continue
      if (hideDone && t.status === 'done') continue
      const kids = ts.filter(k => k.parent === t.id)
      out.push({
        id: t.id,
        depth,
        text: t.text,
        status: t.status,
        kids: kids.length,
        kidsDone: kids.filter(k => k.status === 'done').length,
        isCollapsed: t.isCollapsed && !isAll,
        by: t.by,
        isNew: t.isNew === true,
      })
      if (isAll || !t.isCollapsed) walk(t.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

/** Marks the agent's tasks that `after` has and `before` did not, when the person is away. */
export function markNew(before: readonly Task[], after: Task[], isAway: boolean): Task[] {
  if (!isAway) return after
  const had = new Set(before.map(t => t.id))
  return after.map(t => (had.has(t.id) || t.by !== 'agent' ? t : { ...t, isNew: true as const }))
}

/**
 * Whether a task the tracker adds now counts as new.
 * - A terminal that reports focus both ways (Terminal.app): new while the window is away.
 * - Rex reports tab switches but not leaving the app, so a "focused" there may be
 *   someone in their browser: everything added during a turn they have not replied
 *   to is new, and leaving a tab after a look still clears the marks.
 * - Focus never reported, or never seen going out: the same since-your-last-message rule.
 */
export function isAwayNow(focus: string, hasSeenBlur: boolean, isRex: boolean): boolean {
  if (isRex || !hasSeenBlur) return true
  return focus !== 'focused'
}

/** Leaving the window after a look: what was new has been seen. */
export const isLookOver = (was: string, now: string) => was === 'focused' && now === 'blurred'

/** Drops every new mark: the person has looked. */
export function clearNew(ts: readonly Task[]): Task[] {
  return ts.map(({ isNew: _, ...t }) => t)
}

/** A parent follows its subtasks: done when all are, active when any has started. */
export function rollup(ts0: readonly Task[]): Task[] {
  const ts = normalize(ts0).map(t => ({ ...t }))
  for (const t of [...ts].reverse()) {
    const kids = ts.filter(k => k.parent === t.id)
    if (kids.length === 0) continue
    if (kids.every(k => k.status === 'done')) t.status = 'done'
    else if (t.status === 'done' && !t.isStatusLocked)
      t.status = kids.some(k => k.status !== 'pending') ? 'active' : 'pending'
    else if (t.status === 'pending' && kids.some(k => k.status !== 'pending')) t.status = 'active'
  }
  return ts
}

const descendants = (ts: readonly Task[], id: string): Set<string> => {
  const out = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const t of ts) {
      if (t.parent !== null && (t.parent === id || out.has(t.parent)) && !out.has(t.id)) {
        out.add(t.id)
        grew = true
      }
    }
  }
  return out
}

export type OpResult = {
  tasks: Task[]
  /** What to tell the agent, if anything. */
  line?: string
  /** The order or shape changed: the agent gets the whole open list. */
  isStructural: boolean
  /** Tell the agent now, without waiting for more edits. */
  isUrgent?: boolean
}

export function parseOp(v: unknown): Op | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id : ''
  switch (o.op) {
    case 'toggle':
    case 'delete':
    case 'up':
    case 'down':
    case 'indent':
    case 'outdent':
      return id ? { op: o.op, id } : null
    case 'edit':
      return id && cleanText(o.text) ? { op: 'edit', id, text: cleanText(o.text) } : null
    case 'collapse':
      return id ? { op: 'collapse', id, value: o.value === true } : null
    case 'add':
      return cleanText(o.text)
        ? {
            op: 'add',
            text: cleanText(o.text),
            after: typeof o.after === 'string' ? o.after : null,
            asChild: o.asChild === true,
          }
        : null
    case 'next':
      return id ? { op: 'next', id } : null
    case 'copy':
      return { op: 'copy' }
    case 'send':
      return { op: 'send' }
    case 'hideDone':
      return { op: 'hideDone' }
    case 'clear':
      return { op: 'clear' }
    case 'undo':
      return { op: 'undo' }
    case 'drop':
      return id && typeof o.target === 'string' && (o.pos === 'before' || o.pos === 'after' || o.pos === 'child')
        ? { op: 'drop', id, target: o.target, pos: o.pos }
        : null
    default:
      return null
  }
}

export function applyOp(ts0: readonly Task[], op: Op, newId: () => string): OpResult {
  const ts = normalize(ts0)
  const same = { tasks: ts, isStructural: false }
  if (op.op === 'add') {
    if (ts.length >= MAX_TASKS) return same
    const anchor = op.after === null ? undefined : ts.find(t => t.id === op.after)
    const parent = anchor ? (op.asChild ? anchor.id : anchor.parent) : null
    const task: Task = {
      id: newId(),
      text: op.text,
      status: 'pending',
      parent,
      by: 'user',
      isStatusLocked: false,
      isCollapsed: false,
    }
    const parentText = parent ? ts.find(t => t.id === parent)?.text : undefined
    return {
      tasks: insertTask(ts, task, op.asChild ? parent : (anchor?.id ?? null)),
      line: `added "${op.text}"${parentText ? ` as a subtask of "${parentText}"` : ''}`,
      isStructural: true,
    }
  }
  // Undo needs the history the hooks module keeps; it never reaches here.
  if (op.op === 'undo' || op.op === 'clear' || op.op === 'copy' || op.op === 'send' || op.op === 'hideDone')
    return op.op === 'clear' && ts.length
      ? { tasks: [], line: 'cleared the whole task list', isStructural: true }
      : same
  const t = ts.find(x => x.id === op.id)
  if (!t) return same
  switch (op.op) {
    case 'toggle': {
      const isDone = t.status !== 'done'
      const kids = descendants(ts, t.id)
      const tasks = ts.map(x =>
        x.id === t.id || kids.has(x.id)
          ? { ...x, status: (isDone ? 'done' : 'pending') as Status, isStatusLocked: isDone || x.id === t.id }
          : x,
      )
      return {
        tasks,
        line: isDone
          ? `checked off "${t.text}"${kids.size ? ' and its subtasks' : ''}: treat as done and skip it`
          : `unchecked "${t.text}": it still needs doing`,
        isStructural: false,
      }
    }
    case 'edit':
      if (op.text === t.text) return same
      return {
        tasks: ts.map(x => (x.id === t.id ? { ...x, text: op.text } : x)),
        line: `reworded "${t.text}" to "${op.text}"`,
        isStructural: true,
      }
    case 'delete': {
      const n = descendants(ts, t.id).size
      return {
        tasks: removeBlock(ts, t.id),
        line: `removed "${t.text}"${n ? ` and its ${n} subtask${n > 1 ? 's' : ''}` : ''}: don't do it`,
        isStructural: true,
      }
    }
    case 'collapse':
      return { tasks: ts.map(x => (x.id === t.id ? { ...x, isCollapsed: op.value } : x)), isStructural: false }
    case 'next': {
      // First among the open tasks at its level, and its parents first at theirs.
      let out = ts
      for (let cur: Task | undefined = t; cur;) {
        const c: Task = cur
        const sibs = siblings(out, c)
        const before = sibs
          .slice(
            0,
            sibs.findIndex(s => s.id === c.id),
          )
          .find(s => s.status !== 'done')
        if (before) out = moveBlock(out, c.id, before.id, 'before')
        cur = c.parent === null ? undefined : out.find(x => x.id === c.parent)
      }
      return {
        tasks: out,
        line: `wants "${t.text}" done next: switch to it now, before the other open tasks`,
        isStructural: true,
        isUrgent: true,
      }
    }
    case 'up':
    case 'down': {
      const sibs = siblings(ts, t)
      const k = sibs.findIndex(s => s.id === t.id)
      const other = sibs[op.op === 'up' ? k - 1 : k + 1]
      if (!other) return same
      return {
        tasks: moveBlock(ts, t.id, other.id, op.op === 'up' ? 'before' : 'after'),
        line: `moved "${t.text}" ${op.op === 'up' ? 'before' : 'after'} "${other.text}"`,
        isStructural: true,
      }
    }
    case 'indent': {
      const sibs = siblings(ts, t)
      const prev = sibs[sibs.findIndex(s => s.id === t.id) - 1]
      if (!prev) return same
      return {
        tasks: moveBlock(ts, t.id, prev.id, 'child'),
        line: `made "${t.text}" a subtask of "${prev.text}"`,
        isStructural: true,
      }
    }
    case 'outdent': {
      const parent = t.parent === null ? undefined : ts.find(x => x.id === t.parent)
      if (!parent) return same
      return {
        tasks: moveBlock(ts, t.id, parent.id, 'after'),
        line: `moved "${t.text}" out of "${parent.text}"`,
        isStructural: true,
      }
    }
    case 'drop': {
      const target = ts.find(x => x.id === op.target)
      if (!target || target.id === t.id || descendants(ts, t.id).has(target.id)) return same
      return {
        tasks: moveBlock(ts, t.id, target.id, op.pos),
        line:
          op.pos === 'child'
            ? `made "${t.text}" a subtask of "${target.text}"`
            : `moved "${t.text}" ${op.pos} "${target.text}"`,
        isStructural: true,
      }
    }
  }
}

/** The one message the agent gets for a batch of edits. */
export function composeNote(lines: readonly string[], ts: readonly Task[], isStructural: boolean): string {
  const out = [
    'The user edited your task list in their task pane. Their edits win over your own plan:',
    ...lines.map(l => `- ${l}`),
  ]
  if (isStructural) {
    const open = rows(ts, true).filter(r => r.status !== 'done')
    out.push(
      '',
      open.length
        ? 'Open tasks on the list, in the order the user wants them done (work you planned that is not on the list still counts):'
        : 'No open tasks are left on the list.',
    )
    for (const r of open) out.push(`${'  '.repeat(r.depth)}- ${r.text}${r.status === 'active' ? ' (in progress)' : ''}`)
  }
  return out.join('\n')
}

export type SyncAnswer = {
  add: { ref?: string; text: string; parent?: string | null; status?: Status }[]
  status: Record<string, Status>
  remove: string[]
}

/**
 * The tracker's question. Without `digest` it is asked of the agent itself,
 * over its own conversation; with one, of an observer reading that digest.
 */
export function syncPrompt(ts: readonly Task[], finalReply?: string, digest?: string): string {
  const list = normalize(ts).map(
    t => `${t.id} | ${t.status} | ${t.by} | ${t.isStatusLocked ? 'locked' : '-'} | ${t.parent ?? '-'} | ${t.text}`,
  )
  const self = digest === undefined
  const reply = self
    ? 'Your latest reply, which the conversation above does not show yet:'
    : "The agent's latest reply:"
  return [
    self
      ? '[A side question from the task-pane mod, not from the user. You have no tools here. Answer straight away, without thinking it over, with one JSON object and nothing else.]'
      : 'You keep the task list of an AI coding agent, shown to its user in a side pane. Below is a digest of the latest part of their conversation. Answer with one JSON object and nothing else. In the rules below, "you" means the agent.',
    '',
    ...(self
      ? ['You keep a task list that mirrors the work you are doing for the user, shown to them in a side pane.']
      : ['<digest>', digest, '</digest>']),
    ...(finalReply ? ['', reply, finalReply.slice(0, 4000)] : []),
    '',
    'Current list (id | status | added by | locked | parent | text):',
    ...(list.length ? list : ['(empty)']),
    '',
    'Answer with: {"add":[{"ref":"n1","text":"...","parent":null,"status":"pending"}],"status":{"<id>":"done"},"remove":["<id>"]}',
    '',
    'Rules:',
    '- Track concrete steps of the work you are doing or have said you will do. If you are only chatting or answering a question, answer {"add":[],"status":{},"remove":[]}.',
    '- Each text: imperative, under 60 characters ("Add the pane render hook").',
    '- Track outcomes, not process: leave out reading, exploring or looking around ("Read todo.js", "Inspect the tests") unless that is what the user asked for ("Audit the auth flow", "Find why the build fails").',
    '- Include every deliverable the user asked for that is not code, such as an explanation, a report, a summary or a list of findings ("Explain each bug fixed", "Report each bug with its line and fix").',
    '- Use subtasks when a step breaks into parts: "parent" is an existing id or the "ref" of a task you add above it. Two levels at most.',
    '- Never add a task already on the list, even reworded. Never rename or reorder tasks.',
    '- "status": only tasks whose status changed. "active" for what you are on now, "done" for what is finished.',
    '- A step is done once its work is written or carried out, even before tests run: a later step such as "Run the tests" covers checking it. Mark every step finished since the list was last updated, not only the latest.',
    '- Never change the status of a locked task: the user set it.',
    '- "remove": only tasks added by agent that you dropped from your plan.',
  ].join('\n')
}

const short = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/**
 * A digest of API messages for a small model: what was said in full (trimmed),
 * each tool call by name and its input's opening, each result's opening.
 * The newest part is kept when it runs past `maxChars`.
 */
export function digest(messages: readonly unknown[], maxChars = 12_000): string {
  const lines: string[] = []
  for (const m of messages) {
    if (typeof m !== 'object' || m === null) continue
    const { role, content } = m as { role?: unknown; content?: unknown }
    const who = role === 'assistant' ? 'Agent' : 'User'
    if (typeof content === 'string') {
      lines.push(`${who}: ${short(content, 1500)}`)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const b of content as unknown[]) {
      if (typeof b !== 'object' || b === null) continue
      const x = b as Record<string, unknown>
      if (x.type === 'text' && typeof x.text === 'string') lines.push(`${who}: ${short(x.text, 1500)}`)
      else if (x.type === 'tool_use')
        lines.push(`Agent ran ${String(x.name)}: ${short(JSON.stringify(x.input ?? {}), 200)}`)
      else if (x.type === 'tool_result') {
        const c = x.content
        const text =
          typeof c === 'string'
            ? c
            : Array.isArray(c)
              ? c
                  .map(y =>
                    typeof y === 'object' && y !== null && 'text' in y ? String((y as { text: unknown }).text) : '',
                  )
                  .join(' ')
              : ''
        lines.push(`  ${x.is_error === true ? 'failed' : 'result'}: ${short(text, 200)}`)
      }
    }
  }
  let out = lines.join('\n')
  if (out.length > maxChars) out = `…\n${out.slice(out.length - maxChars)}`
  return out
}

export function parseSync(text: string): SyncAnswer | null {
  const a = text.indexOf('{')
  const b = text.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(a, b + 1))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  const add: SyncAnswer['add'] = []
  for (const x of Array.isArray(o.add) ? o.add : []) {
    if (typeof x !== 'object' || x === null) continue
    const r = x as Record<string, unknown>
    const text = cleanText(r.text)
    if (!text) continue
    add.push({
      text,
      ref: typeof r.ref === 'string' ? r.ref : undefined,
      parent: typeof r.parent === 'string' ? r.parent : null,
      status: isStatus(r.status) ? r.status : 'pending',
    })
  }
  const status: Record<string, Status> = {}
  if (typeof o.status === 'object' && o.status !== null && !Array.isArray(o.status))
    for (const [k, v] of Object.entries(o.status)) if (isStatus(v)) status[k] = v
  const remove = (Array.isArray(o.remove) ? o.remove : []).filter((x): x is string => typeof x === 'string')
  return { add, status, remove }
}

/** Folds the tracker's answer into the list as it stands now, the person's edits kept. */
export function mergeSync(ts0: readonly Task[], s: SyncAnswer, newId: () => string): Task[] {
  let ts = normalize(ts0)
  ts = ts.map(t => {
    const next = s.status[t.id]
    return next && !t.isStatusLocked && t.status !== next ? { ...t, status: next } : t
  })
  for (const id of s.remove) {
    const t = ts.find(x => x.id === id)
    if (!t || t.by !== 'agent' || t.isStatusLocked || t.status === 'done') continue
    const kids = descendants(ts, id)
    if (ts.some(x => kids.has(x.id) && x.by === 'user')) continue
    ts = removeBlock(ts, id)
  }
  const refs = new Map<string, string>()
  for (const a of s.add) {
    if (ts.length >= MAX_TASKS) break
    if (ts.some(t => sameText(t.text, a.text))) continue
    const p = a.parent ?? null
    const parent = p === null ? null : ts.some(t => t.id === p) ? p : (refs.get(p) ?? null)
    const task: Task = {
      id: newId(),
      text: a.text,
      status: a.status ?? 'pending',
      parent,
      by: 'agent',
      isStatusLocked: false,
      isCollapsed: false,
    }
    if (a.ref) refs.set(a.ref, task.id)
    ts = insertTask(ts, task, null)
  }
  return ts
}

// --- Key bindings -----------------------------------------------------------

/** Every pane action a key can do, its default keys and what the help row calls it. */
export const KEY_ACTIONS = {
  up: { keys: ['up', 'k'], what: 'move up' },
  down: { keys: ['down', 'j'], what: 'move down' },
  // g/G as in less, vim and most terminal apps; Home/End where the keyboard has them.
  top: { keys: ['g', 'home'], what: 'first task' },
  bottom: { keys: ['G', 'end'], what: 'last task' },
  'reorder-up': { keys: ['alt+up', 'shift+up', 'K'], what: 'reorder up' },
  'reorder-down': { keys: ['alt+down', 'shift+down', 'J'], what: 'reorder down' },
  nest: { keys: ['alt+right', 'shift+right', 'tab', '>'], what: 'nest under the task above' },
  lift: { keys: ['alt+left', 'shift+left', 'shift+tab', '<'], what: 'lift out a level' },
  fold: { keys: ['left'], what: 'fold, or go to the parent' },
  unfold: { keys: ['right'], what: 'unfold' },
  check: { keys: ['space', 'x'], what: 'check off' },
  edit: { keys: ['enter', 'e'], what: 'edit' },
  add: { keys: ['a'], what: 'add a task' },
  'add-sub': { keys: ['A'], what: 'add a subtask' },
  delete: { keys: ['backspace', 'delete', 'd'], what: 'delete' },
  next: { keys: ['n'], what: 'do next' },
  current: { keys: ['.'], what: 'jump to the current task' },
  'hide-done': { keys: ['h'], what: 'hide or show finished tasks' },
  copy: { keys: ['c'], what: 'copy as Markdown' },
  send: { keys: ['s'], what: 'send edits now' },
  undo: { keys: ['u'], what: 'undo' },
  clear: { keys: ['C'], what: 'clear the list (press twice)' },
  handoff: { keys: ['H'], what: 'give the list to another agent here, or take one over' },
  open: { keys: ['ctrl+x t'], what: 'jump into the pane from the prompt' },
} as const satisfies Record<string, { keys: readonly string[]; what: string }>

export type KeyAction = keyof typeof KEY_ACTIONS
export const isKeyAction = (v: string): v is KeyAction => Object.hasOwn(KEY_ACTIONS, v)

const MODS: Record<string, string> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  opt: 'alt',
  option: 'alt',
  meta: 'alt',
  '⌥': 'alt',
  shift: 'shift',
  '⇧': 'shift',
}
const NAMED: Record<string, string> = {
  return: 'enter',
  enter: 'enter',
  '⏎': 'enter',
  space: 'space',
  ' ': 'space',
  tab: 'tab',
  backspace: 'backspace',
  '⌫': 'backspace',
  delete: 'delete',
  del: 'delete',
  up: 'up',
  '↑': 'up',
  down: 'down',
  '↓': 'down',
  left: 'left',
  '←': 'left',
  right: 'right',
  '→': 'right',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
}

/**
 * One key as the person typed it (`Alt+Up`, `⌥↓`, `ctrl+x t`, `N`), in the
 * one spelling the pane matches on, or why it can't be used.
 */
export function normKey(spec0: string): { key: string } | { error: string } {
  const spec = spec0.trim()
  // A prompt chord: a first key, a space, then one more.
  const chord = spec.split(/\s+/)
  if (chord.length === 2) {
    const [a, b] = chord.map(normKey)
    if (!a || !b || 'error' in a || 'error' in b) return { error: `"${spec}" isn't a chord the pane understands` }
    if (!a.key.startsWith('ctrl+')) return { error: `a two-key chord has to start with a ctrl key, like ctrl+x t` }
    return { key: `${a.key} ${b.key}` }
  }
  if (chord.length > 2 || !spec) return { error: `"${spec0}" isn't a key` }
  // ⌥↑ and ⇧→ come without a +.
  const glyphs = spec.match(/^([⌥⇧]*)([↑↓←→⏎⌫])$/)
  const parts = glyphs ? [...glyphs[1]!, glyphs[2]!] : spec.length === 1 ? [spec] : spec.split('+')
  const last = parts.pop() ?? ''
  const mods = new Set<string>()
  for (const p of parts) {
    const m = MODS[p.toLowerCase()]
    if (!m) return { error: `"${p}" isn't a modifier (use ctrl, alt or shift)` }
    mods.add(m)
  }
  const named = NAMED[last.toLowerCase()]
  const key = named ?? (last.length === 1 ? last : null)
  if (!key) return { error: `"${last}" isn't a key` }
  if (['escape', 'esc'].includes(last.toLowerCase())) return { error: 'Escape always leaves the pane' }
  if (mods.has('ctrl') && ['c', 'd'].includes(key.toLowerCase())) return { error: `ctrl+${key} never reaches the pane` }
  const order = ['ctrl', 'alt', 'shift'].filter(m => mods.has(m))
  return { key: [...order, key].join('+') }
}

/** The bindings in force: each action's defaults unless the person set its keys. */
export function keyMap(overrides: Readonly<Record<string, readonly string[]>>): Record<KeyAction, string[]> {
  const out = {} as Record<KeyAction, string[]>
  const taken = new Set(Object.values(overrides).flat())
  for (const a of Object.keys(KEY_ACTIONS) as KeyAction[]) {
    const own = overrides[a]
    // A default key the person gave to another action leaves this one.
    out[a] = own ? [...own] : KEY_ACTIONS[a].keys.filter(k => !taken.has(k))
  }
  return out
}

/**
 * Gives `action` exactly `keys` (or its defaults, for an empty list) and
 * takes those keys off any other action that had them.
 */
export function rebind(
  overrides: Readonly<Record<string, readonly string[]>>,
  action: KeyAction,
  keys: readonly string[],
): { overrides: Record<string, string[]>; moved: [string, KeyAction][] } {
  const before = keyMap(overrides)
  const next: Record<string, string[]> = {}
  for (const [a, ks] of Object.entries(overrides)) next[a] = ks.filter(k => !keys.includes(k))
  if (keys.length) next[action] = [...keys]
  else delete next[action]
  const moved: [string, KeyAction][] = []
  for (const a of Object.keys(before) as KeyAction[])
    if (a !== action) for (const k of before[a]) if (keys.includes(k)) moved.push([k, a])
  // An action left with no key falls back to its defaults, less any taken.
  for (const [a, ks] of Object.entries(next)) if (ks.length === 0 && a !== action) delete next[a]
  return { overrides: next, moved }
}

const GLYPH: Record<string, string> = { up: '↑', down: '↓', left: '←', right: '→' }
const MAC: Record<string, string> = { alt: '⌥', shift: '⇧', ctrl: '⌃', enter: '⏎', backspace: '⌫' }

/** How the help row spells a key: ⌥↑ on a Mac, alt+↑ elsewhere. */
export function keyLabel(spec: string, isMac: boolean): string {
  if (spec.includes(' ')) return spec
  const parts = spec.split('+')
  const key = parts.pop() ?? ''
  const k = GLYPH[key] ?? (isMac ? (MAC[key] ?? key) : key)
  return isMac ? parts.map(m => MAC[m] ?? m).join('') + k : [...parts, k].join('+')
}

/** Whether a pressed key is `spec` (`alt+up`, `K`, `enter`): a letter's case carries its Shift. */
export function keyMatches(spec: string, k: { key: string; ctrl?: boolean; shift?: boolean; meta?: boolean }): boolean {
  const parts = spec.split('+')
  const want = parts.pop() ?? ''
  const mods = new Set(parts)
  const got = k.key === ' ' ? 'space' : k.key === 'return' ? 'enter' : k.key
  if (got !== want) return false
  if ((k.ctrl === true) !== mods.has('ctrl') || (k.meta === true) !== mods.has('alt')) return false
  return want.length === 1 ? !mods.has('shift') || k.shift === true : (k.shift === true) === mods.has('shift')
}

/** Two actions' first keys as one label: ⌥↑↓ when they differ only in the arrow. */
export function pairLabel(a: string | undefined, b: string | undefined, isMac: boolean): string {
  if (!a || !b) return keyLabel(a ?? b ?? '', isMac)
  const [la, lb] = [keyLabel(a, isMac), keyLabel(b, isMac)]
  const [ga, gb] = [la.slice(-1), lb.slice(-1)]
  if ('↑↓←→'.includes(ga) && '↑↓←→'.includes(gb) && la.slice(0, -1) === lb.slice(0, -1)) return la + gb
  return `${la}/${lb}`
}

// --- Handing the list to another agent --------------------------------------

export const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'pi',
  antigravity: 'Antigravity',
}
export const harnessLabel = (h: string) => HARNESS_LABELS[h] ?? h

/** The queued line that stands for a handoff until its note is sent. */
export const HANDOFF_LINE = 'handed this work over from another agent'

/**
 * Another agent's list, ready to join this one: new ids, nesting kept, and
 * marked as the person's, so this agent's tracker never drops a task it
 * didn't plan itself.
 */
export function handoffTasks(from: readonly Task[], newId: () => string, existing: readonly Task[] = []): Task[] {
  // A task already on the receiving list isn't added twice: its subtasks join that one.
  const ids = new Map<string, string>()
  const kept: Task[] = []
  for (const t of from) {
    const same = existing.find(e => sameText(e.text, t.text))
    if (same) ids.set(t.id, same.id)
    else {
      ids.set(t.id, newId())
      kept.push(t)
    }
  }
  // Not normalized here: a subtask may hang under a task of the receiving list.
  return kept.map(({ isNew: _, ...t }) => ({
    ...t,
    id: ids.get(t.id)!,
    parent: t.parent === null ? null : (ids.get(t.parent) ?? null),
    by: 'user' as const,
  }))
}

/** The note the receiving agent gets: where the work stands and what's left, in order. */
export function handoffNote(fromHarness: string, summary: string | null, ts: readonly Task[]): string {
  const all = rows(ts, true)
  const done = all.filter(r => r.status === 'done')
  const open = all.filter(r => r.status !== 'done')
  const out = [
    `The user handed this work over to you from another coding agent (${harnessLabel(fromHarness)}) working in this folder. Carry on from where it stopped: the task list below is now yours, and the user can still edit it.`,
  ]
  if (summary?.trim()) out.push('', 'Where it stands:', summary.trim())
  if (done.length) {
    out.push('', 'Already done:')
    for (const r of done) out.push(`${'  '.repeat(r.depth)}- ${r.text}`)
  }
  out.push('', open.length ? 'Still to do, in this order:' : 'Nothing is left open on the list.')
  for (const r of open)
    out.push(`${'  '.repeat(r.depth)}- ${r.text}${r.status === 'active' ? ' (was in progress)' : ''}`)
  return out.join('\n')
}

/** Asks a cheap model for the "where it stands" part of a handoff. */
export function handoffSummaryPrompt(ts: readonly Task[], digest: string): string {
  return [
    'Another coding agent is taking over this work. Write where it stands for that agent, in at most 5 short bullet lines: what is done, what was in progress, the files that matter, and anything tried that failed. Plain text, no preamble, no headings.',
    '',
    'Task list:',
    toMarkdown(ts) || '(empty)',
    ...(digest ? ['', 'The latest part of the conversation:', '<digest>', digest, '</digest>'] : []),
  ].join('\n')
}

/**
 * Whether a reply lays out a plan: two or more list items (`- `, `* `, `1. `,
 * `- [ ]`). A turn that only writes a plan uses no tools, so the tracker would
 * otherwise wait for the next turn that does. Hypothetical plans pass this
 * too; the tracker itself leaves them out.
 */
export function looksLikePlan(reply: string | null | undefined): boolean {
  if (!reply) return false
  let n = 0
  for (const line of reply.split('\n'))
    if (/^\s*(?:[-*+•]|\d{1,2}[.)])\s+(?:\[[ xX]\]\s+)?\S/.test(line) && ++n >= 2) return true
  return false
}
