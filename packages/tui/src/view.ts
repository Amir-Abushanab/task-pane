// Draws the pane as lines of text with ANSI styles. Pure: the CLI owns input and I/O.
import { keyLabel, pairLabel, rows as listRows, type KeyAction, type Row, type Session } from '@task-pane/core'
import type { Line } from './keys.ts'

export type Draft = {
  /** The task being renamed, or null for a new one. */
  id: string | null
  /** A new task goes after this one (or first when null). */
  after: string | null
  asChild: boolean
  line: Line
}

export type View = {
  session: Session | null
  /** Shown when there is no session yet. */
  waitingFor: string
  selId: string | null
  top: number
  draft: Draft | null
  isClearing: boolean
  isHelp: boolean
  isFocused: boolean
  message: string | null
  width: number
  height: number
  isMac: boolean
  keys: Record<KeyAction, string[]>
}

// Styles: the terminal's own 16 colours, so the pane follows its theme.
const ESC = '\x1b['
const S = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  inverse: `${ESC}7m`,
  strike: `${ESC}9m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  red: `${ESC}31m`,
}

type Seg = [text: string, style?: string]

/** Joins segments into one line no wider than `w`, padded to it when `pad`. */
export function fit(segs: readonly Seg[], w: number, pad = false, base = ''): string {
  let out = base
  let used = 0
  for (const [text, style = ''] of segs) {
    if (used >= w) break
    const chars = [...text]
    const room = w - used
    const t = chars.length > room ? `${chars.slice(0, Math.max(0, room - 1)).join('')}…` : text
    out += `${style}${t}${S.reset}${base}`
    used += Math.min(chars.length, room)
  }
  if (pad && used < w) out += ' '.repeat(w - used)
  return `${out}${S.reset}`
}

/** The rows in view order, with the draft's new row spliced in. */
export function visible(v: View): (Row & { isDraft?: true })[] {
  if (!v.session) return []
  const rs: (Row & { isDraft?: true })[] = listRows(v.session.tasks, false, v.session.hideDone)
  const d = v.draft
  if (!d || d.id !== null) return rs
  const at = d.after === null ? -1 : rs.findIndex(r => r.id === d.after)
  const parent = at >= 0 ? rs[at] : undefined
  let end = at
  if (at >= 0 && !d.asChild) while (rs[end + 1] && (rs[end + 1]?.depth ?? 0) > (parent?.depth ?? 0)) end++
  const depth = parent ? parent.depth + (d.asChild ? 1 : 0) : 0
  const draftRow = {
    id: '__draft',
    depth,
    text: '',
    status: 'pending' as const,
    kids: 0,
    kidsDone: 0,
    isCollapsed: false,
    by: 'user' as const,
    isNew: false,
    isDraft: true as const,
  }
  rs.splice(end + 1, 0, draftRow)
  return rs
}

function header(v: View): string {
  const s = v.session
  const badge: Seg = v.isFocused ? [' TASKS ', `${S.inverse}${S.bold}${S.yellow}`] : [' tasks ', S.dim]
  if (!s) return fit([badge], v.width)
  const done = s.tasks.filter(t => t.status === 'done').length
  const total = s.tasks.length
  const n = 10
  const filled = total ? Math.round((done / total) * n) : 0
  const fresh = s.tasks.filter(t => t.isNew).length
  const segs: Seg[] = [
    badge,
    [` ${done}/${total} `, S.bold],
    ['▰'.repeat(filled), S.green],
    ['▱'.repeat(n - filled), S.dim],
  ]
  if (fresh) segs.push([` ${fresh} new`, `${S.bold}${S.cyan}`])
  segs.push([` · ${s.harness}`, S.dim])
  if (s.title) segs.push([` · ${s.title}`, S.dim])
  return fit(segs, v.width)
}

function rowLine(v: View, r: Row & { isDraft?: true }, isSel: boolean): string {
  const indent = '  '.repeat(r.depth)
  const fold = r.kids ? (r.isCollapsed ? '▸ ' : '▾ ') : '  '
  const d = v.draft
  const isEditing = d !== null && (r.isDraft === true || d.id === r.id)
  const mark: Seg =
    r.status === 'done' ? ['✔ ', S.green] : r.status === 'active' ? ['▶ ', `${S.bold}${S.yellow}`] : ['○ ', S.dim]
  const base = isSel && !isEditing ? S.inverse : ''
  if (isEditing && d) {
    const { text, cur } = d.line
    const before = text.slice(0, cur)
    const at = text[cur] ?? ' '
    const after = text.slice(cur + 1)
    const segs: Seg[] = [[indent + fold, S.dim], mark, [before]]
    if (!text) segs.push([' ', S.inverse], ['New task · ⏎ save · esc cancel', S.dim])
    else segs.push([at, S.inverse], [after])
    return fit(segs, v.width)
  }
  const textStyle = r.status === 'done' ? `${S.dim}${S.strike}` : r.isNew ? S.bold : ''
  const segs: Seg[] = [[indent + fold, S.dim], mark, [r.text, textStyle]]
  if (r.kids) segs.push([` ${r.kidsDone}/${r.kids}`, S.dim])
  if (r.isNew) segs.push([' new', `${S.bold}${S.cyan}`])
  if (r.by === 'user') segs.push([' •', S.magenta])
  return fit(segs, v.width, isSel, base)
}

/** Help entries: [keys, what], from the bindings in force. */
export function helpEntries(v: View): [string, string][] {
  const k = (a: KeyAction) => v.keys[a][0] ?? ''
  const L = (a: KeyAction) => keyLabel(k(a), v.isMac)
  return [
    [pairLabel(k('up'), k('down'), v.isMac), 'move'],
    [pairLabel(k('reorder-up'), k('reorder-down'), v.isMac), 'reorder'],
    [`${L('nest')}/${L('lift')}`, 'nest'],
    [L('check'), 'check'],
    [L('edit'), 'edit'],
    [`${L('add')}/${L('add-sub')}`, 'add'],
    [L('delete'), 'delete'],
    [L('next'), 'do next'],
    [L('undo'), 'undo'],
    [pairLabel(k('top'), k('bottom'), v.isMac), 'first/last'],
    [L('current'), 'current'],
    [L('hide-done'), 'hide done'],
    [L('copy'), 'copy'],
    [L('send'), 'send now'],
    [L('clear'), 'clear'],
    ['H', 'give or take the list'],
    ['q', 'quit'],
  ]
}

function helpLines(v: View): string[] {
  const all = helpEntries(v)
  const shown = v.isHelp ? all : [...all.slice(0, 7), ['?', 'more'] as [string, string]]
  const lines: string[] = []
  let cur: Seg[] = []
  let used = 0
  for (const [keys, what] of shown) {
    const w = keys.length + what.length + 3
    if (used && used + w > v.width) {
      lines.push(fit(cur, v.width))
      cur = []
      used = 0
    }
    cur.push([keys, S.bold], [` ${what}   `, S.dim])
    used += w
  }
  if (cur.length) lines.push(fit(cur, v.width))
  return lines
}

function statusLine(v: View): string | null {
  const s = v.session
  if (v.isClearing)
    return fit(
      [
        [
          `Press ${keyLabel(v.keys.clear[0] ?? 'C', v.isMac)} again to clear the whole list, any other key to keep it`,
          `${S.bold}${S.red}`,
        ],
      ],
      v.width,
    )
  if (v.message) return fit([[v.message, S.cyan]], v.width)
  if (!s) return null
  if (s.pending.length)
    return fit(
      [
        [`⧗ ${s.pending.length} edit${s.pending.length === 1 ? '' : 's'} queued for the agent`, S.yellow],
        [s.isPendingUrgent ? ' · sending now' : ' · sent at its next step', S.dim],
      ],
      v.width,
    )
  if (s.tracker.lastError) return fit([[`tracker: ${s.tracker.lastError}`, S.red]], v.width)
  if (s.tracker.runningSince) return fit([['tracking…', S.dim]], v.width)
  return null
}

/** The whole screen: exactly `height` lines. */
export function render(v: View): { lines: string[]; listTop: number; rows: (Row & { isDraft?: true })[]; top: number } {
  const help = helpLines(v)
  const status = statusLine(v)
  const head = [header(v), '']
  const room = Math.max(1, v.height - head.length - help.length - (status ? 1 : 0))
  const rs = visible(v)
  const lines = [...head]
  let top = v.top
  if (!v.session) {
    lines.push(fit([[`Waiting for an agent session in ${v.waitingFor}…`, S.dim]], v.width))
  } else if (!rs.length) {
    lines.push(fit([['No tasks yet. The tracker adds them as the agent works.', S.dim]], v.width))
    lines.push(fit([[`Press ${keyLabel(v.keys.add[0] ?? 'a', v.isMac)} to add one.`, S.dim]], v.width))
  } else {
    const focusId = v.draft ? (v.draft.id ?? '__draft') : v.selId
    const at = Math.max(
      0,
      rs.findIndex(r => r.id === focusId),
    )
    if (at < top) top = at
    if (at >= top + room) top = at - room + 1
    top = Math.max(0, Math.min(top, Math.max(0, rs.length - room)))
    for (const r of rs.slice(top, top + room)) lines.push(rowLine(v, r, r.id === v.selId))
  }
  while (lines.length < v.height - help.length - (status ? 1 : 0)) lines.push('')
  if (status) lines.push(status)
  lines.push(...help)
  return { lines: lines.slice(0, v.height), listTop: head.length, rows: rs, top }
}
