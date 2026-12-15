import { test } from 'node:test'
import assert from 'node:assert/strict'
import { edit, freshSession, keyMap, type Session } from '@task-pane/core'
import { decode, editLine } from '../src/keys.ts'
import { render, type View } from '../src/view.ts'
import { pick } from '../src/cli.ts'

const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

test('decode reads arrows with modifiers, alt as an escape prefix, shift+tab, mouse and paste', () => {
  const k = decode('\x1b[A\x1b[1;3B\x1b[1;2A\x1b\x1b[A\x1b[Z \r\x7fG\x03')
  assert.deepEqual(
    k.map(x => (x.type === 'key' ? x : null)),
    [
      { type: 'key', key: 'up' },
      { type: 'key', key: 'down', meta: true },
      { type: 'key', key: 'up', shift: true },
      { type: 'key', key: 'up', meta: true },
      { type: 'key', key: 'tab', shift: true },
      { type: 'key', key: 'space' },
      { type: 'key', key: 'enter' },
      { type: 'key', key: 'backspace' },
      { type: 'key', key: 'G', shift: true },
      { type: 'key', key: 'c', ctrl: true },
    ],
  )
  assert.deepEqual(decode('\x1b[<0;5;7M'), [{ type: 'mouse', button: 0, x: 5, y: 7, isDown: true, isWheel: false }])
  assert.deepEqual(decode('\x1b[200~hi\nthere\x1b[201~'), [{ type: 'paste', text: 'hi\nthere' }])
  assert.deepEqual(decode('\x1b[I'), [{ type: 'focus', isIn: true }])
  assert.deepEqual(decode('\x1b'), [{ type: 'key', key: 'escape' }])
})

test('the line editor inserts at the cursor, jumps words and deletes them', () => {
  let l = { text: 'fix bug', cur: 7 }
  const step = (p: Parameters<typeof editLine>[1]) => {
    const r = editLine(l, p)
    if (r && typeof r === 'object') l = r
    return r
  }
  step({ key: 'left', meta: true })
  for (const ch of 'the ') step({ key: ch === ' ' ? 'space' : ch })
  assert.equal(l.text, 'fix the bug')
  step({ key: 'w', ctrl: true })
  assert.equal(l.text, 'fix bug')
  assert.equal(step({ key: 'enter' }), 'submit')
})

const view = (s: Session | null, extra: Partial<View> = {}): View => ({
  session: s,
  waitingFor: '~/x',
  selId: null,
  top: 0,
  draft: null,
  isClearing: false,
  isHelp: false,
  isFocused: true,
  message: null,
  width: 60,
  height: 14,
  isMac: true,
  keys: keyMap({}),
  ...extra,
})

test('render draws the header, nested rows, marks and the queued-edit line', () => {
  let n = 0
  const id = () => `t${++n}`
  let s = freshSession('codex', 'abc')
  s = edit(s, { op: 'add', text: 'Add the flag', after: null, asChild: false }, id)
  s = edit(s, { op: 'add', text: 'Parse it', after: 't1', asChild: true }, id)
  s = edit(s, { op: 'toggle', id: 't2' }, id)
  const r = render(view(s, { selId: 't1' }))
  const text = r.lines.map(strip)
  assert.equal(r.lines.length, 14)
  assert.match(text[0] ?? '', /TASKS\s+1\/2/)
  assert.match(text[0] ?? '', /codex/)
  assert.match(text[2] ?? '', /▾ ○ Add the flag 1\/1 •/)
  assert.match(text[3] ?? '', /^\s+✔ Parse it/)
  assert.ok(text.some(l => /3 edits queued for the agent/.test(l)))
  assert.ok(text.some(l => /reorder/.test(l)))
  assert.ok(r.lines[2]?.includes('\x1b[7m'), 'the selected row is drawn inverse')
})

test('render shows a draft row where a new task goes, and the waiting line with no session', () => {
  let s = freshSession('pi', 'p')
  s = edit(s, { op: 'add', text: 'One', after: null, asChild: false }, () => 'a')
  const r = render(
    view(s, { selId: 'a', draft: { id: null, after: 'a', asChild: false, line: { text: 'Two', cur: 3 } } }),
  )
  assert.match(strip(r.lines[3] ?? ''), /○ Two/)
  assert.match(strip(render(view(null)).lines[2] ?? ''), /Waiting for an agent session in ~\/x/)
})

test('pick finds the newest session for this folder, a parent or a child of it', () => {
  const all = [
    { harness: 'codex', session: 'new', file: '', updatedAt: 3, cwd: '/w/app', title: null },
    { harness: 'pi', session: 'old', file: '', updatedAt: 1, cwd: '/w', title: null },
  ]
  assert.equal(pick({ cwd: '/w/app/src', isAll: false }, all)?.session, 'new')
  assert.equal(pick({ cwd: '/w/app', harness: 'pi', isAll: false }, all)?.session, 'old')
  assert.equal(pick({ cwd: '/elsewhere', isAll: false }, all), null)
  assert.equal(pick({ cwd: '/elsewhere', isAll: true }, all)?.session, 'new')
})
