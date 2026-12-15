// The panel's key bindings and actions, the model picker, the file watcher.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import type { Session } from '@task-pane/core'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-oc-pane-'))
process.env.TASK_PANE_HOME = tmp
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))

const { edit, freshSession, visibleRows } = await import('@task-pane/core')
const { update } = await import('@task-pane/core/node')
const { act, bar, bindSpec, freshPane, helpText, panelBindings, rowParts, settle, statusLine, windowRows } =
  await import('../src/pane.ts')
const { candidates, parseRef } = await import('../src/model.ts')
const { watchSession } = await import('../src/watch.ts')

function sample(): Session {
  let s = freshSession('opencode', 'p')
  for (const text of ['One', 'Two', 'Three'])
    s = edit(s, { op: 'add', text, after: s.tasks.at(-1)?.id ?? null, asChild: false })
  // "Two" gets a child.
  const two = s.tasks.find(t => t.text === 'Two')!
  s = edit(s, { op: 'add', text: 'Two-a', after: two.id, asChild: true })
  return { ...s, pending: [], history: [] }
}

test('core key specs in OpenTUI binding syntax', () => {
  assert.equal(bindSpec('up'), 'up')
  assert.equal(bindSpec('alt+up'), 'alt+up')
  assert.equal(bindSpec('K'), 'shift+k')
  assert.equal(bindSpec('G'), 'shift+g')
  assert.equal(bindSpec('enter'), 'return')
  assert.equal(bindSpec('shift+tab'), 'shift+tab')
  assert.equal(bindSpec('ctrl+x t'), null)
  assert.equal(bindSpec('>'), null)
})

test('panel bindings follow core defaults and overrides', () => {
  const b = Object.fromEntries(panelBindings().map(x => [x.action, x.keys]))
  assert.deepEqual(b['reorder-up'], ['alt+up', 'shift+up', 'shift+k'])
  assert.deepEqual(b.nest, ['alt+right', 'shift+right', 'tab'])
  assert.deepEqual(b.check, ['space', 'x'])
  assert.deepEqual(b.edit, ['return', 'e'])
  assert.equal(b.open, undefined, 'the prompt chord is not a panel key')
  const o = Object.fromEntries(panelBindings({ check: ['c'] }).map(x => [x.action, x.keys]))
  assert.deepEqual(o.check, ['c'])
  assert.equal(o.copy, undefined, 'a key given away leaves its old action')
  assert.match(helpText({}, true), /↑↓ move · ⌥↑↓ reorder · tab\/⇧tab nest · space check · ⏎ edit/)
})

test('moving, checking, nesting, deleting', () => {
  const s = sample()
  const rows = visibleRows(s)
  assert.deepEqual(
    rows.map(r => r.text),
    ['One', 'Two', 'Two-a', 'Three'],
  )
  let p = freshPane()
  p = act('down', s, p).pane
  assert.equal(p.selId, rows[1]!.id)
  p = act('bottom', s, p).pane
  assert.equal(p.selId, rows[3]!.id)
  assert.equal(act('down', s, p).pane.selId, rows[3]!.id, 'stops at the end')
  p = act('top', s, p).pane
  assert.deepEqual(act('check', s, p).effect, { kind: 'op', op: { op: 'toggle', id: rows[0]!.id } })
  assert.deepEqual(act('reorder-down', s, p).effect, { kind: 'op', op: { op: 'down', id: rows[0]!.id } })
  assert.deepEqual(act('nest', s, p).effect, { kind: 'op', op: { op: 'indent', id: rows[0]!.id } })
  assert.deepEqual(act('next', s, p).effect, { kind: 'op', op: { op: 'next', id: rows[0]!.id } })
  assert.deepEqual(act('edit', s, p).effect, { kind: 'edit', id: rows[0]!.id, text: 'One' })
  assert.deepEqual(act('add', s, p).effect, { kind: 'add', after: rows[0]!.id, asChild: false })
  assert.deepEqual(act('add-sub', s, p).effect, { kind: 'add', after: rows[0]!.id, asChild: true })
  assert.deepEqual(act('undo', s, p).effect, { kind: 'op', op: { op: 'undo' } })
  assert.deepEqual(act('hide-done', s, p).effect, { kind: 'op', op: { op: 'hideDone' } })
  assert.equal(act('copy', s, p).effect.kind, 'copy')
  // Deleting "Two" moves the selection past its subtree, to "Three".
  const onTwo = { selId: rows[1]!.id, selIndex: 1 }
  const d = act('delete', s, onTwo)
  assert.deepEqual(d.effect, { kind: 'op', op: { op: 'delete', id: rows[1]!.id } })
  assert.equal(d.pane.selId, rows[3]!.id)
  // Fold: collapse, then from a child go to its parent.
  assert.deepEqual(act('fold', s, onTwo).effect, { kind: 'op', op: { op: 'collapse', id: rows[1]!.id, value: true } })
  assert.equal(act('fold', s, { selId: rows[2]!.id, selIndex: 2 }).pane.selId, rows[1]!.id)
  // Clear asks first, and only with something to clear.
  assert.equal(act('clear', s, p).effect.kind, 'clear')
  assert.equal(act('clear', freshSession('opencode', 'e'), p).effect.kind, 'none')
})

test('the selection survives the list changing under it', () => {
  const s = sample()
  const rows = visibleRows(s)
  const p = { selId: rows[3]!.id, selIndex: 3 }
  const after = edit(s, { op: 'delete', id: rows[3]!.id })
  assert.equal(settle(after, p).selId, rows[2]!.id)
  assert.deepEqual(settle(freshSession('opencode', 'z'), p), { selId: null, selIndex: 0 })
})

test('drawing helpers', () => {
  const s = sample()
  const rows = visibleRows(s)
  assert.deepEqual(rowParts(rows[1]!), { indent: '', fold: '▾ ', mark: '○ ', tone: 'pending', count: ' 0/1' })
  assert.equal(rowParts(rows[2]!).indent, '  ')
  assert.equal(bar(1, 4, 8), '▰▰▱▱▱▱▱▱')
  assert.equal(bar(0, 0, 4), '▱▱▱▱')
  assert.equal(statusLine(s), null)
  assert.deepEqual(statusLine({ ...s, pending: ['x', 'y'] }), {
    text: '⧗ 2 edits queued · sent with your next message',
    tone: 'warning',
  })
  assert.match(statusLine({ ...s, pending: ['x'], isWorking: true })!.text, /sent at the next step/)
  assert.equal(statusLine({ ...s, tracker: { ...s.tracker, lastError: 'boom' } })!.tone, 'error')
  const w = windowRows(rows, 3, 0, 2)
  assert.deepEqual(
    w.rows.map(r => r.text),
    ['Two-a', 'Three'],
  )
  assert.equal(w.top, 2)
})

test('the tracker model: set, else a cheap reliable small one, never a free gateway model', () => {
  const models = [
    { providerID: 'opencode', id: 'deepseek-v4.1-flash-free', cost: [{ input: 0, output: 0 }] },
    { providerID: 'opencode-go', id: 'hy4-flash', cost: [{ input: 0.07, output: 0.28 }] },
    { providerID: 'opencode-go', id: 'claude-haiku-5-5', cost: [{ input: 0.1, output: 0.5 }] },
    { providerID: 'opencode-go', id: 'minimax-m4', cost: [{ input: 0.8, output: 3.1 }] },
    { providerID: 'opencode-go', id: 'gemini-4-argon', cost: [{ input: 4, output: 20 }] },
    { providerID: 'anthropic', id: 'claude-sonnet-5-5', cost: [{ input: 3, output: 15 }] },
    { providerID: 'anthropic', id: 'claude-haiku-5-5', cost: [{ input: 1, output: 5 }], enabled: false },
  ]
  const label = (rs: { providerID: string; id: string }[]) => rs.map(r => `${r.providerID}/${r.id}`)
  assert.deepEqual(label(candidates(models, { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' }, null)), [
    'opencode-go/claude-haiku-5-5',
    'opencode-go/hy4-flash',
  ])
  assert.deepEqual(label(candidates(models, { providerID: 'opencode-go', id: 'minimax-m4' }, null)), [
    'opencode-go/claude-haiku-5-5',
    'opencode-go/hy4-flash',
    'opencode-go/minimax-m4',
  ])
  assert.deepEqual(
    label(
      candidates(models, { providerID: 'anthropic', id: 'claude-sonnet-5-5' }, parseRef('anthropic/claude-haiku-5-5')),
    ),
    [
      'anthropic/claude-haiku-5-5',
      'opencode-go/claude-haiku-5-5',
      'opencode-go/hy4-flash',
      'anthropic/claude-sonnet-5-5',
    ],
  )
  assert.deepEqual(parseRef('a/b#high'), { providerID: 'a', id: 'b', variant: 'high' })
  assert.equal(parseRef('nope'), null)
})

test('the watcher reports the file as it changes', async () => {
  const seen: (number | null)[] = []
  const stop = watchSession('opencode', 'w1', s => seen.push(s ? s.tasks.length : null), 10)
  update('opencode', 'w1', s => edit(s, { op: 'add', text: 'A', after: null, asChild: false }))
  await new Promise(r => setTimeout(r, 40))
  update('opencode', 'w1', s => edit(s, { op: 'add', text: 'B', after: null, asChild: false }))
  await new Promise(r => setTimeout(r, 40))
  stop()
  assert.deepEqual(seen, [null, 1, 2])
})
