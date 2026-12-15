import { expect, mock, test } from 'claude-code/testing'

import type { Task } from '../types'
import { editKey, type Edit } from '../hooks/list'
import {
  applyOp,
  clearNew,
  composeNote,
  isAwayNow,
  isLookOver,
  keyLabel,
  keyMap,
  markNew,
  mergeSync,
  normKey,
  pairLabel,
  parseSync,
  rebind,
  rollup,
  rows,
  syncPrompt,
} from '../hooks/tree'

let n = 0
const id = () => `n${++n}`
const task = (id: string, text: string, parent: string | null = null, extra: Partial<Task> = {}): Task => ({
  id,
  text,
  status: 'pending',
  parent,
  by: 'agent',
  isStatusLocked: false,
  isCollapsed: false,
  ...extra,
})
const order = (ts: Task[]) => rows(ts, true).map(r => `${'-'.repeat(r.depth)}${r.text}`)

const LIST = [task('a', 'A'), task('a1', 'A1', 'a'), task('a2', 'A2', 'a'), task('b', 'B'), task('c', 'C')]

test('reorder, nest and lift keep subtrees together', () => {
  expect(order(applyOp(LIST, { op: 'down', id: 'a' }, id).tasks)).toEqual(['B', 'A', '-A1', '-A2', 'C'])
  expect(order(applyOp(LIST, { op: 'up', id: 'a2' }, id).tasks)).toEqual(['A', '-A2', '-A1', 'B', 'C'])
  expect(order(applyOp(LIST, { op: 'indent', id: 'b' }, id).tasks)).toEqual(['A', '-A1', '-A2', '-B', 'C'])
  expect(order(applyOp(LIST, { op: 'outdent', id: 'a1' }, id).tasks)).toEqual(['A', '-A2', 'A1', 'B', 'C'])
  expect(order(applyOp(LIST, { op: 'drop', id: 'c', target: 'a', pos: 'before' }, id).tasks)).toEqual([
    'C',
    'A',
    '-A1',
    '-A2',
    'B',
  ])
  expect(order(applyOp(LIST, { op: 'drop', id: 'c', target: 'a1', pos: 'child' }, id).tasks)).toEqual([
    'A',
    '-A1',
    '--C',
    '-A2',
    'B',
  ])
  // A task never lands inside its own subtree.
  expect(order(applyOp(LIST, { op: 'drop', id: 'a', target: 'a1', pos: 'after' }, id).tasks)).toEqual(order(LIST))
})

test('checking off a parent checks its subtasks; finishing all subtasks finishes the parent', () => {
  const r = applyOp(LIST, { op: 'toggle', id: 'a' }, id)
  expect(
    rollup(r.tasks)
      .filter(t => t.status === 'done')
      .map(t => t.id),
  ).toEqual(['a', 'a1', 'a2'])
  expect(r.line).toContain('checked off "A" and its subtasks')
  const both = rollup(
    applyOp(applyOp(LIST, { op: 'toggle', id: 'a1' }, id).tasks, { op: 'toggle', id: 'a2' }, id).tasks,
  )
  expect(both.find(t => t.id === 'a')?.status).toBe('done')
})

test('the note to the agent names the edits and, after a reorder, the open order', () => {
  const r = applyOp(LIST, { op: 'down', id: 'a' }, id)
  const note = composeNote([r.line ?? ''], r.tasks, r.isStructural)
  expect(note).toContain('moved "A" after "B"')
  expect(note).toContain('- B\n- A\n  - A1\n  - A2\n- C')
})

test("the tracker adds, nests and updates, but leaves the person's choices alone", () => {
  const locked = applyOp(LIST, { op: 'toggle', id: 'b' }, id).tasks
  const answer = parseSync(
    'Sure: {"add":[{"ref":"x","text":"D"},{"text":"D1","parent":"x","status":"active"},{"text":"a  1"}],' +
      '"status":{"b":"pending","c":"done"},"remove":["a2"]}',
  )
  expect(answer).not.toBeNull()
  const merged = mergeSync(locked, answer!, id)
  expect(order(merged)).toEqual(['A', '-A1', 'B', 'C', 'D', '-D1'])
  expect(merged.find(t => t.id === 'b')?.status).toBe('done')
  expect(merged.find(t => t.id === 'c')?.status).toBe('done')
  expect(parseSync('no json here')).toBeNull()
})

const PANE = {
  plugin: 'task-pane',
  component: 'Pane',
  requestId: 'task-pane',
  props: {
    title: 'Tasks',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('the pane draws on every surface, and edits there reach the agent as a note', async ($, on) => {
  const appended: string[] = []
  on('command.register', () => ({ value: { command: 'taskpane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('env.get', () => ({ value: undefined }))
  mock.store(on)
  // A timer resolves at once here: its callback runs straight away.
  on('clock.after', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 0 }))
  on('session.append', (_, e, next) => {
    for (const b of e.message.content) if (b.type === 'text') appended.push(String(b.text))
    return next(e)
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  for (const surface of ['vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /tracking: haiku/ }))?.text).toContain('tracking: haiku')
    // Cost and cache stay hidden until asked for.
    expect(await ui.find({ type: 'Text', text: /tracker ≈|cache warm/ })).toBeUndefined()
    await ui.input({ key: 'add', text: `From ${surface}`, kind: 'submit' })
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
  expect((await ui.find({ type: 'Text', text: /From mobile/ }))?.text).toContain('From mobile')
  expect((await ui.find({ type: 'Text', text: /^0\/2$/ }))?.text).toBe('0/2')
  await ui.unmount()

  const all = appended.join('\n')
  expect(all).toContain('added "From vscode"')
  expect(all).toContain('added "From mobile"')
  expect(all).toContain('The user edited your task list')
})

test('the tracker prompt asks for outcomes, keeping exploration only when it was the ask', () => {
  const prompt = syncPrompt([], undefined, 'User: fix the invoice tests')
  expect(prompt).toContain('Track outcomes, not process')
  expect(prompt).toContain('unless that is what the user asked for')
  expect(prompt).toContain('Include every deliverable the user asked for that is not code')
})

test('new marks: only the agent tasks added while away, cleared after a look', () => {
  const t = (id: string, by: 'agent' | 'user' = 'agent'): Task => ({
    id,
    text: id,
    status: 'pending',
    parent: null,
    by,
    isStatusLocked: false,
    isCollapsed: false,
  })
  const before = [t('a')]
  const after = [t('a'), t('b'), t('c', 'user')]
  const away = markNew(before, after, true)
  expect(away.filter(x => x.isNew).map(x => x.id)).toEqual(['b'])
  expect(rows(away).find(r => r.id === 'b')?.isNew).toBe(true)
  // Watching as it is added: nothing is new.
  expect(markNew(before, after, false).some(x => x.isNew)).toBe(false)
  expect(clearNew(away).some(x => x.isNew)).toBe(false)
  // Only leaving after a look clears the marks; coming back keeps them to read.
  expect(isLookOver('focused', 'blurred')).toBe(true)
  expect(isLookOver('blurred', 'focused')).toBe(false)
  expect(isLookOver('unknown', 'blurred')).toBe(false)
})

test('what counts as new depends on what the terminal reports', () => {
  // Terminal.app reports both ways: only time away counts.
  expect(isAwayNow('focused', true, false)).toBe(false)
  expect(isAwayNow('blurred', true, false)).toBe(true)
  // Rex misses leaving the app: an unreplied turn counts even while "focused".
  expect(isAwayNow('focused', true, true)).toBe(true)
  // Focus never seen going out: not trusted.
  expect(isAwayNow('focused', false, false)).toBe(true)
  expect(isAwayNow('unknown', false, false)).toBe(true)
})

test('keys: spellings parse to one form, rebinding moves a key, labels follow the platform', () => {
  expect(normKey('Alt+Up')).toEqual({ key: 'alt+up' })
  expect(normKey('⌥↓')).toEqual({ key: 'alt+down' })
  expect(normKey('option+shift+right')).toEqual({ key: 'alt+shift+right' })
  expect(normKey('N')).toEqual({ key: 'N' })
  expect(normKey('Return')).toEqual({ key: 'enter' })
  expect(normKey('ctrl+x  t')).toEqual({ key: 'ctrl+x t' })
  expect('error' in normKey('esc')).toBe(true)
  expect('error' in normKey('ctrl+c')).toBe(true)
  expect('error' in normKey('hyper+k')).toBe(true)
  expect('error' in normKey('x t')).toBe(true)

  // Giving u to "next" takes it off undo, which keeps nothing else.
  const r = rebind({}, 'next', ['u'])
  expect(r.moved).toEqual([['u', 'undo']])
  const km = keyMap(r.overrides)
  expect(km.next).toEqual(['u'])
  expect(km.undo).toEqual([])
  // A default key given away leaves its default action.
  expect(keyMap(rebind({}, 'check', ['k']).overrides).up).toEqual(['up'])
  // Back to defaults.
  expect(keyMap(rebind(r.overrides, 'next', []).overrides).next).toEqual(['n'])

  expect(keyLabel('alt+up', true)).toBe('⌥↑')
  expect(keyLabel('alt+up', false)).toBe('alt+↑')
  expect(keyLabel('enter', true)).toBe('⏎')
  expect(pairLabel('alt+up', 'alt+down', true)).toBe('⌥↑↓')
  expect(pairLabel('ctrl+up', 'K', false)).toBe('ctrl+↑/K')
})

test('the edit field edits like a prompt line, with undo', () => {
  const e0: Edit = { id: null, after: null, asChild: false, text: '' }
  const type = (e: Edit, ...keys: { key: string; ctrl?: true; meta?: true }[]): Edit =>
    keys.reduce<Edit>((x, k) => {
      const r = editKey(x, k)
      return r && typeof r === 'object' ? r : x
    }, e)
  let e = type(e0, ...'fix the bug'.split('').map(key => ({ key })))
  expect(e.text).toBe('fix the bug')
  e = type(e, { key: 'left', meta: true }, { key: 'left', meta: true }, { key: 'w' }, { key: 'e' }, { key: 'space' })
  expect(e.text).toBe('fix we the bug')
  e = type(e, { key: '_', ctrl: true }, { key: '_', ctrl: true }, { key: '_', ctrl: true })
  expect(e.text).toBe('fix the bug')
  e = type(e, { key: 'end' }, { key: 'backspace', meta: true })
  expect(e.text).toBe('fix the ')
  e = type(e, { key: 'u', ctrl: true })
  expect(e.text).toBe('')
  expect(editKey(e, { key: 'return' })).toBe('submit')
  expect(editKey(e, { key: 'escape' })).toBe('cancel')
})

test('a paste taken back from the prompt goes into the edit field at the cursor, as one line', () => {
  const r = editKey({ id: 'x', after: null, asChild: false, text: 'fix bug', cur: 4 }, {
    key: 'paste',
    text: 'the\nnasty ',
  } as never)
  expect(r !== null && typeof r === 'object' ? r.text : r).toBe('fix the nasty bug')
})
