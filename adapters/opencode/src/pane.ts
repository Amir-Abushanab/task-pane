// The session panel's behaviour apart from drawing: which keys it binds and
// what each key does to the list. Pure, so the tests drive it directly.
import {
  keyLabel,
  keyMap,
  KEY_ACTIONS,
  pairLabel,
  toMarkdown,
  visibleRows,
  type KeyAction,
  type Op,
  type Row,
  type Session,
} from '@task-pane/core'

/** The panel's name for `ui.panel.open`. */
export const PANEL = 'task-pane'

/**
 * A core key spec ("alt+up", "K", "enter") in OpenTUI's binding syntax
 * ("alt+up", "shift+k", "return"), or null when the panel cannot bind it.
 */
export function bindSpec(spec: string): string | null {
  if (/\s/.test(spec)) return null // a prompt chord ("ctrl+x t") is not a panel key
  const parts = spec.split('+')
  let key = parts.pop() ?? ''
  const mods = [...parts]
  if (!key) return null
  // "<" and ">" are shifted punctuation the binding parser may not take; tab and shift+tab do the same.
  if (key === '<' || key === '>') return null
  if (key === 'enter') key = 'return'
  if (key.length === 1 && key !== key.toLowerCase()) {
    key = key.toLowerCase()
    if (!mods.includes('shift')) mods.push('shift')
  }
  return [...mods, key].join('+')
}

/** Each action the panel binds and its keys, from core's defaults and the person's overrides. */
export function panelBindings(
  overrides: Readonly<Record<string, readonly string[]>> = {},
): { action: KeyAction; keys: string[]; what: string }[] {
  const map = keyMap(overrides)
  const out: { action: KeyAction; keys: string[]; what: string }[] = []
  for (const action of Object.keys(map) as KeyAction[]) {
    if (action === 'open') continue
    const keys = [...new Set(map[action].flatMap(k => bindSpec(k) ?? []))]
    if (keys.length) out.push({ action, keys, what: KEY_ACTIONS[action].what })
  }
  return out
}

export type Pane = { selId: string | null; selIndex: number }
export const freshPane = (): Pane => ({ selId: null, selIndex: 0 })

export type Effect =
  | { kind: 'none' }
  | { kind: 'op'; op: Op }
  | { kind: 'edit'; id: string; text: string }
  | { kind: 'add'; after: string | null; asChild: boolean }
  | { kind: 'clear' }
  | { kind: 'copy'; text: string }
  | { kind: 'handoff' }

/** The selected row: the one with `selId`, else the one now at its old place. */
function selected(rows: readonly Row[], p: Pane): { row: Row | undefined; index: number } {
  let i = p.selId === null ? -1 : rows.findIndex(r => r.id === p.selId)
  if (i < 0) i = Math.max(0, Math.min(p.selIndex, rows.length - 1))
  return { row: rows[i], index: i }
}

const at = (rows: readonly Row[], i: number): Pane => {
  const j = Math.max(0, Math.min(i, rows.length - 1))
  return { selId: rows[j]?.id ?? null, selIndex: j }
}

/** Keeps the selection on a row that is still there (after a delete, a fold, a tracker run). */
export function settle(s: Session | null, p: Pane): Pane {
  if (!s) return p
  const rows = visibleRows(s)
  return at(rows, selected(rows, p).index)
}

export function act(action: KeyAction, s: Session, p0: Pane): { pane: Pane; effect: Effect } {
  const rows = visibleRows(s)
  const { row, index } = selected(rows, p0)
  const p = at(rows, index)
  const none = { pane: p, effect: { kind: 'none' } as Effect }
  const op = (o: Op, pane: Pane = p) => ({ pane, effect: { kind: 'op', op: o } as Effect })
  switch (action) {
    case 'up':
      return { pane: at(rows, index - 1), effect: { kind: 'none' } }
    case 'down':
      return { pane: at(rows, index + 1), effect: { kind: 'none' } }
    case 'top':
      return { pane: at(rows, 0), effect: { kind: 'none' } }
    case 'bottom':
      return { pane: at(rows, rows.length - 1), effect: { kind: 'none' } }
    case 'current': {
      const i = rows.findIndex(r => r.status === 'active')
      const j = i >= 0 ? i : rows.findIndex(r => r.status === 'pending')
      return { pane: j >= 0 ? at(rows, j) : p, effect: { kind: 'none' } }
    }
    case 'add':
      return { pane: p, effect: { kind: 'add', after: row?.id ?? null, asChild: false } }
    case 'add-sub':
      return row ? { pane: p, effect: { kind: 'add', after: row.id, asChild: true } } : none
    case 'hide-done':
      return op({ op: 'hideDone' })
    case 'undo':
      return op({ op: 'undo' })
    case 'send':
      return op({ op: 'send' })
    case 'clear':
      return s.tasks.length ? { pane: p, effect: { kind: 'clear' } } : none
    case 'copy':
      return { pane: p, effect: { kind: 'copy', text: toMarkdown(s.tasks) } }
    case 'handoff':
      return { pane: p, effect: { kind: 'handoff' } }
    case 'open':
      return none
  }
  if (!row) return none
  switch (action) {
    case 'reorder-up':
      return op({ op: 'up', id: row.id })
    case 'reorder-down':
      return op({ op: 'down', id: row.id })
    case 'nest':
      return op({ op: 'indent', id: row.id })
    case 'lift':
      return op({ op: 'outdent', id: row.id })
    case 'fold': {
      if (row.kids && !row.isCollapsed) return op({ op: 'collapse', id: row.id, value: true })
      const t = s.tasks.find(x => x.id === row.id)
      const parent = t?.parent ? rows.findIndex(r => r.id === t.parent) : -1
      return parent >= 0 ? { pane: at(rows, parent), effect: { kind: 'none' } } : none
    }
    case 'unfold':
      return row.kids && row.isCollapsed ? op({ op: 'collapse', id: row.id, value: false }) : none
    case 'check':
      return op({ op: 'toggle', id: row.id })
    case 'edit':
      return { pane: p, effect: { kind: 'edit', id: row.id, text: row.text } }
    case 'delete': {
      // The selection moves to the row after the deleted one's subtree.
      let next = index + 1
      while (rows[next] && (rows[next]?.depth ?? 0) > row.depth) next++
      const after = rows[next] ?? rows[index - 1]
      return op({ op: 'delete', id: row.id }, { selId: after?.id ?? null, selIndex: after ? Math.min(next, index) : 0 })
    }
    case 'next':
      return op({ op: 'next', id: row.id })
  }
  return none
}

// --- Drawing helpers --------------------------------------------------------

export type Tone = 'done' | 'active' | 'pending'

export function rowParts(r: Row): { indent: string; fold: string; mark: string; tone: Tone; count: string } {
  return {
    indent: '  '.repeat(r.depth),
    fold: r.kids ? (r.isCollapsed ? '▸ ' : '▾ ') : '',
    mark: r.status === 'done' ? '✔ ' : r.status === 'active' ? '▶ ' : '○ ',
    tone: r.status,
    count: r.kids ? ` ${r.kidsDone}/${r.kids}` : '',
  }
}

/** "▰▰▰▱▱▱" for done of total. */
export function bar(done: number, total: number, n = 8): string {
  const filled = total ? Math.round((done / total) * n) : 0
  return '▰'.repeat(filled) + '▱'.repeat(n - filled)
}

/** One line on what is waiting or wrong, or null. */
export function statusLine(s: Session): { text: string; tone: 'warning' | 'error' | 'muted' } | null {
  const n = s.pending.length
  if (n)
    return {
      text: `⧗ ${n} edit${n === 1 ? '' : 's'} queued · ${s.isPendingUrgent ? 'sending now' : s.isWorking ? 'sent at the next step' : 'sent with your next message'}`,
      tone: 'warning',
    }
  if (s.tracker.lastError) return { text: `tracker: ${s.tracker.lastError}`, tone: 'error' }
  if (s.tracker.runningSince) return { text: 'tracking…', tone: 'muted' }
  return null
}

/** The rows that fit in `room` lines, keeping the selected one in view. */
export function windowRows(
  rows: readonly Row[],
  selIndex: number,
  top: number,
  room: number,
): { rows: Row[]; top: number } {
  const r = Math.max(1, room)
  let t = top
  if (selIndex < t) t = selIndex
  if (selIndex >= t + r) t = selIndex - r + 1
  t = Math.max(0, Math.min(t, Math.max(0, rows.length - r)))
  return { rows: rows.slice(t, t + r), top: t }
}

/** The panel's one-line key help, from the bindings in force. */
export function helpText(
  overrides: Readonly<Record<string, readonly string[]>> = {},
  isMac = process.platform === 'darwin',
): string {
  const m = keyMap(overrides)
  const k = (a: KeyAction) => m[a][0]
  const L = (a: KeyAction) => keyLabel(k(a) ?? '', isMac)
  return [
    `${pairLabel(k('up'), k('down'), isMac)} move`,
    `${pairLabel(k('reorder-up'), k('reorder-down'), isMac)} reorder`,
    `${keyLabel(m.nest.includes('tab') ? 'tab' : (k('nest') ?? ''), isMac)}/${keyLabel(m.lift.includes('shift+tab') ? 'shift+tab' : (k('lift') ?? ''), isMac)} nest`,
    `${L('check')} check`,
    `${L('edit')} edit`,
    `${L('add')}/${L('add-sub')} add`,
    `${L('delete')} delete`,
    `${L('next')} do next`,
    `${L('undo')} undo`,
    `${L('hide-done')} hide done`,
    `${L('send')} send now`,
    'esc close',
  ].join(' · ')
}
