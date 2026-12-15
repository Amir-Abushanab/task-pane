// Drawing the list as terminal lines. Pure: takes rows and a theme, returns
// strings that each fit the width, so tests can check it without a terminal.
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { KEY_ACTIONS, keyLabel, pairLabel, type Row } from '@task-pane/core'

/** The parts of pi's Theme the pane uses. */
export type Styler = {
  fg(
    color: 'accent' | 'border' | 'borderAccent' | 'success' | 'muted' | 'dim' | 'text' | 'warning' | 'error',
    text: string,
  ): string
  bg(color: 'selectedBg', text: string): string
  bold(text: string): string
  strikethrough(text: string): string
}

export type PaneState = {
  rows: readonly Row[]
  done: number
  total: number
  focused: boolean
  cursor: number
  /** A row being written: replaces row `index`, or sits after it when `isNew` (-1: at the top). */
  editing: { index: number; line: string; isNew: boolean; depth: number } | null
  /** "syncing…", "2 edits queued": shown under the list. */
  status: string | null
  hideDone: boolean
  isMac: boolean
}

const MARK = { done: '✓', active: '◉', pending: '○' } as const

function rowText(r: Row, width: number, t: Styler): string {
  const indent = '  '.repeat(r.depth)
  const fold = r.kids ? (r.isCollapsed ? '▸' : '▾') : ' '
  const mark =
    r.status === 'done'
      ? t.fg('success', MARK.done)
      : r.status === 'active'
        ? t.fg('accent', MARK.active)
        : t.fg('muted', MARK.pending)
  const extra = r.isCollapsed && r.kids ? t.fg('dim', ` ${r.kidsDone}/${r.kids}`) : ''
  const room = Math.max(1, width - visibleWidth(indent) - 4 - visibleWidth(extra))
  const plain = truncateToWidth(r.text, room, '…')
  let text =
    r.status === 'done' ? t.fg('dim', plain) : r.status === 'active' ? t.fg('accent', plain) : t.fg('text', plain)
  if (r.isNew) text = t.bold(text)
  return `${indent}${t.fg('dim', fold)}${mark} ${text}${extra}`
}

/** The help rows shown while the pane has focus, wrapped to the width. */
function helpLines(width: number, isMac: boolean): string[] {
  const k = (a: keyof typeof KEY_ACTIONS) => keyLabel(KEY_ACTIONS[a].keys[0], isMac)
  const items = [
    `${pairLabel('up', 'down', isMac)} move`,
    `${pairLabel(KEY_ACTIONS['reorder-up'].keys[0], KEY_ACTIONS['reorder-down'].keys[0], isMac)} reorder`,
    `tab/⇧tab nest`,
    `space check`,
    `${k('edit')} edit`,
    `${k('add')} add`,
    `${k('add-sub')} sub`,
    `${k('delete')} delete`,
    `${k('next')} do next`,
    `${k('undo')} undo`,
    `${k('hide-done')} hide done`,
    `${k('send')} send`,
    'esc back',
  ]
  const out: string[] = []
  let line = ''
  for (const it of items) {
    const next = line ? `${line} · ${it}` : it
    if (visibleWidth(next) > width && line) {
      out.push(line)
      line = it
    } else line = next
  }
  if (line) out.push(line)
  return out
}

/** The first visible row index that keeps `cursor` on screen. */
function scrollTop(count: number, cursor: number, room: number, prevTop = 0): number {
  if (count <= room) return 0
  let top = Math.min(Math.max(prevTop, 0), count - room)
  if (cursor < top) top = cursor
  if (cursor >= top + room) top = cursor - room + 1
  return Math.max(0, top)
}

/** The boxed overlay: a title with progress, the rows, then status and (focused) help. */
export function renderPane(
  s: PaneState,
  width: number,
  maxHeight: number,
  t: Styler,
  top = 0,
): { lines: string[]; top: number } {
  const w = Math.max(12, width)
  const inner = w - 4
  const border = (x: string) => t.fg(s.focused ? 'borderAccent' : 'border', x)
  const title = ` Tasks ${s.total ? `${s.done}/${s.total}` : ''}${s.hideDone ? ' (done hidden)' : ''} `
  const titleText = truncateToWidth(title, w - 4, '…')
  const head =
    border('╭─') + t.fg('accent', titleText) + border(`${'─'.repeat(Math.max(0, w - 3 - visibleWidth(titleText)))}╮`)
  const box = (content: string, selected = false) => {
    const fitted = truncateToWidth(content, inner, '…', true)
    return `${border('│')} ${selected ? t.bg('selectedBg', fitted) : fitted} ${border('│')}`
  }

  // The rows, with the line being written spliced in.
  type Line = { text: string; selected: boolean }
  const body: Line[] = s.rows.map((r, i) => ({
    text: rowText(r, inner, t),
    selected: s.focused && !s.editing && i === s.cursor,
  }))
  let cursorLine = s.cursor
  if (s.editing) {
    const e = s.editing
    const text = `${'  '.repeat(e.depth)} ${t.fg('accent', '›')} ${e.line}`
    if (e.isNew) {
      body.splice(e.index + 1, 0, { text, selected: false })
      cursorLine = e.index + 1
    } else {
      body[e.index] = { text, selected: false }
      cursorLine = e.index
    }
  }
  if (!body.length)
    body.push({ text: t.fg('dim', s.focused ? 'No tasks yet. a adds one.' : 'No tasks yet.'), selected: false })

  const foot: string[] = []
  if (s.status) foot.push(t.fg('dim', s.status))
  if (s.focused) for (const h of helpLines(inner, s.isMac)) foot.push(t.fg('dim', h))

  const room = Math.max(1, maxHeight - 2 - foot.length)
  // Overflow: keep a line each for "↑ n more" and "↓ n more" so the cursor row is never covered.
  const listRoom = body.length > room ? Math.max(1, room - 2) : room
  const first = scrollTop(body.length, Math.max(0, cursorLine), listRoom, top)
  const shown = body.slice(first, first + listRoom)
  const below = body.length - (first + shown.length)
  if (body.length > room) {
    shown.unshift({ text: first > 0 ? t.fg('dim', `↑ ${first} more`) : '', selected: false })
    shown.push({ text: below > 0 ? t.fg('dim', `↓ ${below} more`) : '', selected: false })
  }
  const lines = [head]
  for (const l of shown) lines.push(box(l.text, l.selected))
  for (const f of foot) lines.push(box(f))
  lines.push(border(`╰${'─'.repeat(w - 2)}╯`))
  return { lines, top: first }
}

/** The narrow-terminal fallback above the editor: a progress line and the open tasks around the current one. */
export function renderCompact(
  rows: readonly Row[],
  done: number,
  total: number,
  width: number,
  t: Styler,
  max = 5,
): string[] {
  if (!total) return []
  const open = rows.filter(r => r.status !== 'done')
  const at = Math.max(
    0,
    open.findIndex(r => r.status === 'active'),
  )
  const pick = open.slice(at, at + max)
  const head = `${t.fg('accent', 'Tasks')} ${t.fg('dim', `${done}/${total}`)}${open.length > pick.length ? t.fg('dim', ` · ${open.length - pick.length} more`) : ''}`
  return [head, ...pick.map(r => rowText(r, width, t))].map(l => truncateToWidth(l, width, '…'))
}
