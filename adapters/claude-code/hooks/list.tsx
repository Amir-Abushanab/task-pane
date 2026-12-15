// The list itself, drawn on the terminal and the desktop app: keys and the
// mouse (drag to reorder, drag right to nest). Every edit is posted to the
// hooks module, which owns the list and hands back the next rows.
import type { ClientKeyEvent, ClientModule } from 'claude-code'

import type { Op, Press, Row } from '../types'

/** `keys`: each action's keys, spelled as tree.ts's normKey spells them. */
/** H's picker: other agents' sessions in this folder, chosen by number. */
type Picker = { mode: 'give' | 'take'; labels: string[] }
type Props = { rows: Row[]; empty: string; keys: Record<string, string[]>; press?: Press; picker?: Picker | null }
type Drag = { from: number; x0: number; y0: number; x: number; y: number; isMoved: boolean; wasSelected: boolean }
export type Edit = {
  id: string | null
  after: string | null
  asChild: boolean
  text: string
  /** Where the cursor stands in `text`; its end when absent. */
  cur?: number
  /** Earlier [text, cursor] pairs, newest last, for undo. */
  past?: [string, number][]
}
type Local = {
  selId: string | null
  top: number
  drag: Drag | null
  edit: Edit | null
  known?: string[]
  isClearing?: boolean
  /** The last handed-in key acted on. */
  seq?: number
}

const MARK = { done: '✔', active: '▶', pending: '○' } as const
const STATUS_COLOR = { done: 'success', active: 'claude', pending: 'subtle' } as const
const NEST = 3 // columns dragged right (or left) that nest (or lift) a task

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c)
const wordLeft = (t: string, i: number) => {
  while (i > 0 && !isWordChar(t[i - 1])) i--
  while (i > 0 && isWordChar(t[i - 1])) i--
  return i
}
const wordRight = (t: string, i: number) => {
  while (i < t.length && !isWordChar(t[i])) i++
  while (i < t.length && isWordChar(t[i])) i++
  return i
}

/**
 * One key in the edit field, as a prompt line edits: arrows and word jumps
 * (alt+arrows), Home/End and ctrl+a/e, backspace and alt+backspace or ctrl+w,
 * ctrl+u and ctrl+k, undo with ctrl+_ (as Claude Code's prompt) or alt+z.
 * Answers the field after the key, 'submit', 'cancel', or null for a key it
 * doesn't use.
 */
export function editKey(e: Edit, k: ClientKeyEvent & { text?: string }): Edit | 'submit' | 'cancel' | null {
  const t = e.text
  const c = Math.max(0, Math.min(t.length, e.cur ?? t.length))
  const ctrl = k.ctrl === true
  const alt = k.meta === true
  const move = (cur: number): Edit => ({ ...e, cur })
  const change = (text: string, cur: number): Edit =>
    text === t ? move(cur) : { ...e, text, cur, past: [...(e.past ?? []), [t, c] as [string, number]].slice(-100) }
  // A paste the hooks took back from the prompt: one line, no control characters.
  if (k.key === 'paste') {
    const ins = (k.text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '')
    return ins ? change(t.slice(0, c) + ins + t.slice(c), c + ins.length) : null
  }
  switch (k.key) {
    case 'return':
      return 'submit'
    case 'escape':
      return 'cancel'
    case 'left':
      return move(alt || ctrl ? wordLeft(t, c) : Math.max(0, c - 1))
    case 'right':
      return move(alt || ctrl ? wordRight(t, c) : Math.min(t.length, c + 1))
    case 'home':
      return move(0)
    case 'end':
      return move(t.length)
    case 'backspace': {
      const from = alt || ctrl ? wordLeft(t, c) : Math.max(0, c - 1)
      return change(t.slice(0, from) + t.slice(c), from)
    }
    case 'delete':
      return change(t.slice(0, c) + t.slice(c + 1), c)
  }
  if (ctrl) {
    switch (k.key) {
      case 'a':
        return move(0)
      case 'e':
        return move(t.length)
      case 'w':
        return change(t.slice(0, wordLeft(t, c)) + t.slice(c), wordLeft(t, c))
      case 'u':
        return change(t.slice(c), 0)
      case 'k':
        return change(t.slice(0, c), c)
      case '_':
      case '-':
      case '/':
        break
      default:
        return null
    }
  }
  const isUndo = (ctrl && ['_', '-', '/'].includes(k.key)) || (alt && k.key === 'z')
  if (isUndo) {
    const prev = e.past?.at(-1)
    return prev ? { ...e, text: prev[0], cur: prev[1], past: e.past?.slice(0, -1) } : e
  }
  if (alt) return null
  const ch = k.key === 'space' ? ' ' : k.key
  return ch.length === 1 ? change(t.slice(0, c) + ch + t.slice(c), c + 1) : null
}

/** Whether a pressed key is `spec` (`alt+up`, `K`, `enter`): a letter's case carries its Shift. */
const matches = (spec: string, k: ClientKeyEvent) => {
  const parts = spec.split('+')
  const want = parts.pop() ?? ''
  const mods = new Set(parts)
  const got = k.key === ' ' ? 'space' : k.key === 'return' ? 'enter' : k.key
  if (got !== want) return false
  if ((k.ctrl === true) !== mods.has('ctrl') || (k.meta === true) !== mods.has('alt')) return false
  return want.length === 1 ? !mods.has('shift') || k.shift === true : (k.shift === true) === mods.has('shift')
}

const List: ClientModule<Props, Local> = (props, s) => {
  const { Box, Text } = s.elements
  const rows = props.rows
  const st0: Local = s.state ?? { selId: null, top: 0, drag: null, edit: null }
  const height = Math.max(1, (s.rows || rows.length + 1) - (st0.edit && st0.edit.id === null ? 1 : 0))
  // Follow the tracker: when it adds tasks, the cursor moves to the first of
  // them and the view shows them all, as far as they fit. Never mid-edit or
  // mid-drag, never for the person's own adds, and not on the first draw.
  const known = new Set(st0.known ?? rows.map(r => r.id))
  const added = rows.map((r, i) => ({ r, i })).filter(({ r }) => !known.has(r.id) && r.by === 'agent')
  const isFollowing = added.length > 0 && !st0.edit && !st0.drag
  const first = added[0]
  const last = added[added.length - 1]
  const st: Local =
    isFollowing && first && last
      ? { ...st0, selId: first.r.id, top: Math.min(first.i, Math.max(st0.top, last.i - height + 1)) }
      : st0
  const found = rows.findIndex(r => r.id === st.selId)
  const sel = found >= 0 ? found : Math.min(Math.max(0, st.top), Math.max(0, rows.length - 1))
  const cur = rows[sel] as Row | undefined
  let top = st.top
  if (sel < top) top = sel
  if (sel >= top + height) top = sel - height + 1
  top = Math.max(0, Math.min(top, Math.max(0, rows.length - height)))
  // Remember exactly the rows drawn now, so the next render settles (a list
  // that kept ids of deleted rows would set its state on every render).
  const ids = rows.map(r => r.id)
  const isKnownStale = !st0.known || ids.length !== st0.known.length || ids.some(id => !known.has(id))
  const seq = props.press?.seq ?? 0
  const isNewPress = st0.seq !== undefined && seq > st0.seq
  if ((isKnownStale || st0.seq === undefined) && !isNewPress)
    s.setState({ ...st, top, selId: cur?.id ?? null, known: ids, seq })

  let didSet = false
  const set = (patch: Partial<Local>) => {
    didSet = true
    const next: Local = {
      selId: cur?.id ?? null,
      top,
      drag: st.drag,
      edit: st.edit,
      isClearing: st.isClearing,
      known: ids,
      seq,
      ...patch,
    }
    // Tell the hooks when typing or a clear begins or ends: then every key is the list's.
    if ((next.edit !== null) !== (st.edit !== null) || !!next.isClearing !== !!st.isClearing)
      post({ op: 'mode', isEditing: next.edit !== null, isClearing: !!next.isClearing } as unknown as Op)
    s.setState(next)
  }
  // Messages to the hooks go out once per handled event, as one batch: two
  // posts in one go would leave only the last.
  let outbox: unknown[] = []
  const post = (op: Op) => {
    outbox.push(op)
  }
  const flush = () => {
    if (!outbox.length) return
    const ops = outbox
    outbox = []
    s.post({ op: 'batch', ops } as never)
  }
  const go = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))]
    if (r) set({ selId: r.id })
  }
  const startAdd = (asChild: boolean) =>
    set({ edit: { id: null, after: cur?.id ?? null, asChild: asChild && !!cur, text: '' } })

  const handle = (k: ClientKeyEvent) => {
    // Typing: keys handed in by the hooks edit the text here (the field itself
    // never has the keys on a docked terminal pane).
    if (st.edit) {
      const e = st.edit
      const next = editKey(e, k)
      if (next === 'cancel') return set({ edit: null })
      if (next === 'submit') {
        const text = e.text.trim()
        if (text && e.id) post({ op: 'edit', id: e.id, text })
        if (text && !e.id) post({ op: 'add', text, after: e.after, asChild: e.asChild })
        return set({ edit: null })
      }
      if (next) set({ edit: next })
      return
    }
    const is = (action: string) => (props.keys[action] ?? []).some(spec => matches(spec, k))
    // The picker takes the next key: a number picks, anything else cancels.
    if (props.picker) {
      const n = Number(k.key)
      return post(
        (Number.isInteger(n) && n >= 1 && n <= props.picker.labels.length
          ? { op: 'handoffPick', n }
          : { op: 'handoffCancel' }) as unknown as Op,
      )
    }
    if (is('handoff')) return post({ op: 'handoff' } as unknown as Op)
    // Clear asks once; its key again clears, any other key keeps the list.
    if (st.isClearing) {
      set({ isClearing: false })
      if (is('clear')) post({ op: 'clear' })
      return
    }
    if (is('clear')) return rows.length ? set({ isClearing: true }) : undefined
    if (is('undo')) return post({ op: 'undo' })
    if (is('copy')) return post({ op: 'copy' })
    if (is('send')) return post({ op: 'send' })
    if (is('hide-done')) return post({ op: 'hideDone' })
    if (is('current')) {
      // The task in progress, else the first one still open.
      const i = rows.findIndex(r => r.status === 'active')
      return go(i >= 0 ? i : rows.findIndex(r => r.status !== 'done'))
    }
    if (is('add')) return startAdd(false)
    if (is('add-sub')) return startAdd(true)
    if (is('top')) return go(0)
    if (is('bottom')) return go(rows.length - 1)
    if (is('up')) return go(sel - 1)
    if (is('down')) return go(sel + 1)
    if (!cur) return
    if (is('reorder-up')) return post({ op: 'up', id: cur.id })
    if (is('reorder-down')) return post({ op: 'down', id: cur.id })
    if (is('nest')) return post({ op: 'indent', id: cur.id })
    if (is('lift')) return post({ op: 'outdent', id: cur.id })
    if (is('next')) return post({ op: 'next', id: cur.id })
    if (is('check')) return post({ op: 'toggle', id: cur.id })
    if (is('fold')) {
      if (cur.kids && !cur.isCollapsed) return post({ op: 'collapse', id: cur.id, value: true })
      for (let i = sel - 1; i >= 0; i--) if ((rows[i]?.depth ?? 0) < cur.depth) return go(i)
      return
    }
    if (is('unfold')) {
      if (cur.isCollapsed) post({ op: 'collapse', id: cur.id, value: false })
      return
    }
    if (is('edit')) return set({ edit: { id: cur.id, after: null, asChild: false, text: cur.text } })
    if (is('delete')) {
      const next = rows[sel + 1] ?? rows[sel - 1]
      post({ op: 'delete', id: cur.id })
      return set({ selId: next?.id ?? null })
    }
  }
  s.onKey(k => {
    handle(k)
    flush()
  })
  // A key the hooks handed in (each once): act on it as if pressed here.
  if (isNewPress && props.press?.key) {
    handle(props.press.key)
    if (!didSet) set({})
    flush()
  } else if (isNewPress) set({})

  const onPointer = (p: Parameters<Parameters<typeof s.onPointer>[0]>[0]) => {
    // A click gives the list the keys; have the pane take the window too, so
    // its badge lights and its keys show.
    if (p.type === 'down' && p.button === 'left') post({ op: 'focusPane' } as unknown as Op)
    if (st.edit) return
    const idx = top + p.y
    if (p.type === 'down' && p.button === 'left') {
      const r = rows[idx]
      if (!r) return
      return set({
        selId: r.id,
        drag: { from: idx, x0: p.x, y0: p.y, x: p.x, y: p.y, isMoved: false, wasSelected: r.id === cur?.id },
      })
    }
    const d = st.drag
    if (!d) return
    if (p.type === 'move') {
      const isMoved = d.isMoved || p.y !== d.y0 || Math.abs(p.x - d.x0) >= NEST
      if (p.x !== d.x || p.y !== d.y || isMoved !== d.isMoved) set({ drag: { ...d, x: p.x, y: p.y, isMoved } })
      return
    }
    if (p.type !== 'up') return
    set({ drag: null })
    const from = rows[d.from]
    if (!from) return
    if (!d.isMoved) {
      const col = from.depth * 2
      if (p.x <= col + 1 && from.kids) post({ op: 'collapse', id: from.id, value: !from.isCollapsed })
      else if (p.x <= col + 3) post({ op: 'toggle', id: from.id })
      else if (d.wasSelected) set({ drag: null, edit: { id: from.id, after: null, asChild: false, text: from.text } })
      return
    }
    const to = Math.max(0, Math.min(rows.length - 1, top + p.y))
    const dx = p.x - d.x0
    if (to === d.from) {
      if (dx >= NEST) post({ op: 'indent', id: from.id })
      else if (dx <= -NEST) post({ op: 'outdent', id: from.id })
      return
    }
    const target = rows[to]
    if (!target) return
    post({
      op: 'drop',
      id: from.id,
      target: target.id,
      pos: dx >= NEST ? 'child' : to > d.from ? 'after' : 'before',
    })
  }
  s.onPointer(p => {
    onPointer(p)
    flush()
  })

  const width = Math.max(10, s.columns || 40)
  const drop = st.drag?.isMoved ? Math.max(0, Math.min(rows.length - 1, top + st.drag.y)) : -1
  const isNesting = !!st.drag && st.drag.x - st.drag.x0 >= NEST

  // The field draws its own cursor: on a docked terminal pane the keys come
  // in through the hooks, never to a native input.
  const editor = (indent: number, e: Edit) => {
    const c = Math.max(0, Math.min(e.text.length, e.cur ?? e.text.length))
    return (
      <Box key="editor" flexDirection="row">
        <Text color="suggestion">
          {' '.repeat(indent)}
          {e.id ? '✎ ' : '+ '}
        </Text>
        {e.text ? (
          <Text wrap="truncate-start">
            {e.text.slice(0, c)}
            <Text inverse>{e.text[c] ?? ' '}</Text>
            {e.text.slice(c + 1)}
          </Text>
        ) : (
          <Text>
            <Text inverse> </Text>
            <Text color="subtle">{e.id ? 'Task (empty cancels)' : 'New task (empty cancels)'} · ⏎ save</Text>
          </Text>
        )}
      </Box>
    )
  }

  const out = []
  if (props.picker) {
    out.push(
      <Text color="suggestion" bold>
        {props.picker.mode === 'take' ? 'Take over a list' : 'Give this list to'}: press its number (any other key
        cancels)
      </Text>,
    )
    props.picker.labels.forEach((l, i) =>
      out.push(
        <Text>
          <Text color="suggestion"> {i + 1} </Text>
          <Text>{l}</Text>
        </Text>,
      ),
    )
    return <Box flexDirection="column">{out}</Box>
  }
  if (st.isClearing)
    out.push(
      <Text color="warning" bold>
        Press {props.keys.clear?.[0] ?? 'C'} again to clear all {rows.length} tasks ({props.keys.undo?.[0] ?? 'u'}{' '}
        undoes it), any other key to keep them
      </Text>,
    )
  if (rows.length === 0 && !st.edit) out.push(<Text color="subtle">{props.empty}</Text>)
  for (let i = top; i < Math.min(rows.length, top + height); i++) {
    const r = rows[i]
    if (!r) continue
    if (st.edit && st.edit.id === r.id) {
      out.push(editor(r.depth * 2, st.edit))
      continue
    }
    const caret = r.kids ? (r.isCollapsed ? '▸' : '▾') : ' '
    const indent = ' '.repeat(r.depth * 2)
    const count = r.kids ? ` ${r.kidsDone}/${r.kids}` : ''
    const isSel = i === sel && !st.drag?.isMoved
    const isDragged = !!st.drag?.isMoved && i === st.drag.from
    const isDrop = i === drop && !isDragged
    const room = Math.max(1, width - indent.length - 4 - count.length - 1)
    const text = r.text.length > room ? `${r.text.slice(0, room - 1)}…` : r.text
    const isDone = r.status === 'done'
    // Theme keys only, so the list follows the person's theme, light or dark.
    const markColor = isDragged ? 'inactive' : STATUS_COLOR[r.status]
    const textColor =
      isDragged || isDone ? 'inactive' : isDrop ? 'suggestion' : r.status === 'active' ? 'claude' : 'text'
    out.push(
      <Box key={r.id} flexDirection="row">
        <Text color={isDrop ? 'suggestion' : 'subtle'}>
          {indent}
          {isDrop ? (isNesting ? '↳' : drop > (st.drag?.from ?? 0) ? '⤓' : '⤒') : caret}{' '}
        </Text>
        <Text color={markColor} inverse={isSel} bold={r.status === 'active'}>
          {MARK[r.status]}
        </Text>
        <Text
          color={textColor}
          inverse={isSel}
          bold={r.status === 'active' || isDrop || r.isNew}
          strikethrough={isDone}
          underline={isDrop}
        >
          {' '}
          {text}
        </Text>
        {r.isNew ? <Text color="suggestion"> new</Text> : null}
        {r.by === 'user' ? <Text color="remember"> ●</Text> : null}
        {count ? <Text color={r.kidsDone === r.kids ? 'success' : 'subtle'}>{count}</Text> : null}
      </Box>,
    )
    if (st.edit && st.edit.id === null && st.edit.after === r.id) {
      const indent = (r.depth + (st.edit.asChild ? 1 : 0)) * 2
      out.push(editor(indent, st.edit))
    }
  }
  if (st.edit && st.edit.id === null && (st.edit.after === null || !rows.some(r => r.id === st.edit?.after)))
    out.push(editor(0, st.edit))

  return <Box flexDirection="column">{out}</Box>
}

export default List
