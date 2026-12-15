// Taking a list over at session start is opt-in: these tests turn it on.
process.env.TASK_PANE_CARRY_HOURS = '6'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  digestEvents,
  edit,
  receiveHandoff,
  freshGate,
  freshSession,
  gate,
  recordTrack,
  seen,
  summary,
  takeNote,
  track,
  visibleRows,
} from '../src/index.ts'
import { appendEvent, listSessions, load, readEvents, update } from '../src/node.ts'
import type { Session } from '../src/index.ts'

let n = 0
const id = () => `t${++n}`

test('the tracker adds tasks from a digest and marks them new while away', async () => {
  let asked = ''
  const r = await track({
    tasks: [],
    digest: digestEvents([
      { kind: 'user', text: 'add a --priority flag' },
      { kind: 'tool', name: 'Edit', input: { file: 'todo.js' } },
    ]),
    ask: async p => {
      asked = p
      return {
        text: '{"add":[{"ref":"n1","text":"Add --priority flag","status":"active"}],"status":{},"remove":[]}',
        inTokens: 900,
        outTokens: 40,
        model: 'cheap',
      }
    },
    isAway: true,
    newId: id,
  })
  assert.match(asked, /Agent ran Edit/)
  assert.equal(r.tasks[0]?.text, 'Add --priority flag')
  assert.equal(r.tasks[0]?.status, 'active')
  assert.equal(r.tasks[0]?.isNew, true)
  assert.equal(r.isChanged, true)
  const s = recordTrack(freshSession('test', 's'), r)
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tracker.inTokens, 900)
  assert.equal(seen(s).tasks[0]?.isNew, undefined)
})

test('an unreadable answer leaves the list alone', async () => {
  const r = await track({ tasks: [], digest: 'x', ask: async () => ({ text: 'no json here' }) })
  assert.equal(r.isUnreadable, true)
  assert.deepEqual(r.tasks, [])
})

test('edits queue one note for the agent, with the open list after a reorder', () => {
  let s = freshSession('test', 's')
  s = edit(s, { op: 'add', text: 'Write tests', after: null, asChild: false }, id)
  const a = s.tasks[0]!.id
  s = edit(s, { op: 'add', text: 'Fix the bug', after: a, asChild: false }, id)
  const b = s.tasks[1]!.id
  s = edit(s, { op: 'up', id: b }, id)
  assert.deepEqual(
    visibleRows(s).map(r => r.text),
    ['Fix the bug', 'Write tests'],
  )
  const { session, note } = takeNote(s)
  assert.ok(note)
  assert.match(note, /Their edits win/)
  assert.match(note, /in the order the user wants/)
  assert.ok(note.indexOf('Fix the bug') < note.lastIndexOf('Write tests'))
  assert.deepEqual(session.pending, [])
  assert.equal(takeNote(session).note, null)
})

test('undo restores the list before the last edit', () => {
  let s = freshSession('test', 's')
  s = edit(s, { op: 'add', text: 'One', after: null, asChild: false }, id)
  s = edit(s, { op: 'toggle', id: s.tasks[0]!.id }, id)
  assert.equal(s.tasks[0]?.status, 'done')
  s = edit(s, { op: 'undo' }, id)
  assert.equal(s.tasks[0]?.status, 'pending')
  assert.equal(summary(s).total, 1)
})

test('undo keeps tasks the tracker added after the edit', () => {
  let s = freshSession('test', 's')
  s = edit(s, { op: 'add', text: 'Mine', after: null, asChild: false }, id)
  s = {
    ...s,
    tasks: [
      ...s.tasks,
      {
        id: 'agent1',
        text: 'From the tracker',
        status: 'pending',
        parent: null,
        by: 'agent',
        isStatusLocked: false,
        isCollapsed: false,
      },
    ],
  }
  s = edit(s, { op: 'undo' }, id)
  assert.deepEqual(
    s.tasks.map(t => t.text),
    ['From the tracker'],
  )
})

test('do next is urgent', () => {
  let s = freshSession('test', 's')
  s = edit(s, { op: 'add', text: 'One', after: null, asChild: false }, id)
  s = edit(s, { op: 'add', text: 'Two', after: s.tasks[0]!.id, asChild: false }, id)
  s = takeNote(s).session
  s = edit(s, { op: 'next', id: s.tasks[1]!.id }, id)
  assert.equal(s.isPendingUrgent, true)
  assert.equal(visibleRows(s)[0]?.text, 'Two')
  s = takeNote(s).session
  s = edit(s, { op: 'next', id: visibleRows(s)[0]!.id }, id)
  assert.equal(s.isPendingUrgent, true, 'do next on the first task still tells the agent')
})

test('the gate runs on the first tool call, then every 4 calls and 30s, and at a turn end', () => {
  let g = gate(freshGate(), 'turnStart', 0).gate
  let r = gate(g, 'tool', 1000)
  assert.equal(r.isDue, true)
  g = r.gate
  for (const t of [2000, 3000, 4000]) {
    r = gate(g, 'tool', t)
    assert.equal(r.isDue, false)
    g = r.gate
  }
  r = gate(g, 'tool', 5000)
  assert.equal(r.isDue, false, 'four calls but under 30s')
  g = r.gate
  r = gate(g, 'tool', 40_000)
  assert.equal(r.isDue, true)
  assert.equal(gate(r.gate, 'turnEnd', 41_000).isDue, true)
  assert.equal(gate(freshGate(), 'turnEnd', 0).isDue, false, 'a chat-only turn')
})

test('the session file round-trips under its lock, and the event log keeps the newest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'))
  process.env.TASK_PANE_HOME = dir
  try {
    update('codex', 'abc', s => edit({ ...s, cwd: '/x' }, { op: 'add', text: 'One', after: null, asChild: false }, id))
    assert.equal(load('codex', 'abc').tasks[0]?.text, 'One')
    assert.equal(listSessions()[0]?.harness, 'codex')
    assert.equal(listSessions()[0]?.cwd, '/x')
    for (let i = 0; i < 5; i++) appendEvent('codex', 'abc', { kind: 'agent', text: `m${i}` })
    assert.deepEqual(
      readEvents('codex', 'abc', 2).map(e => (e.kind === 'agent' ? e.text : '')),
      ['m3', 'm4'],
    )
    assert.equal(fs.existsSync(path.join(dir, 'sessions', 'codex', 'abc.json.lock')), false)
  } finally {
    delete process.env.TASK_PANE_HOME
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a new session in the same folder carries over the last unfinished list, with a summary, once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  process.env.TASK_PANE_HOME = dir
  const { carryOver, handoff } = await import('../src/node.ts')
  try {
    update('claude-code', 'cc1', s => {
      let x: Session = { ...s, cwd: work }
      x = edit(x, { op: 'add', text: 'Add the flag', after: null, asChild: false }, id)
      const a = x.tasks[0]!.id
      x = edit(x, { op: 'add', text: 'Parse it', after: a, asChild: true }, id)
      x = edit(x, { op: 'toggle', id: x.tasks[1]!.id }, id)
      x = edit(x, { op: 'add', text: 'Write tests', after: a, asChild: false }, id)
      return { ...x, pending: [] }
    })
    let asked = ''
    const got = await carryOver({ harness: 'codex', session: 'cx1' }, work, {
      ask: async p => {
        asked = p
        return { text: '- Flag parsing is written in src/flags.ts' }
      },
    })
    assert.ok(got)
    assert.match(asked, /Add the flag/)
    assert.deepEqual(
      got.tasks.map(t => [t.text, t.status, t.by]),
      [
        ['Add the flag', 'pending', 'user'],
        ['Parse it', 'done', 'user'],
        ['Write tests', 'pending', 'user'],
      ],
    )
    assert.equal(load('claude-code', 'cc1').handedTo?.harness, 'codex')
    const { note, session } = takeNote(got)
    assert.ok(note)
    assert.match(note, /from another coding agent \(Claude Code\)/)
    assert.match(note, /Progress so far:\n- Flag parsing/)
    assert.match(note, /Already done:\n  - Parse it/)
    assert.match(note, /Still to do, in this order:\n- Add the flag\n- Write tests/)
    assert.equal(session.handoff, null)
    // Handed on already: a third session doesn't take it again.
    assert.equal(await carryOver({ harness: 'pi', session: 'p1' }, work), null)
    // A manual handoff back works, and the receiver's own queued edits ride along.
    update('claude-code', 'cc2', s =>
      edit({ ...s, cwd: work }, { op: 'add', text: 'Mine', after: null, asChild: false }, id),
    )
    const back = await handoff(
      { harness: 'codex', session: 'cx1' },
      { harness: 'claude-code', session: 'cc2' },
      { summary: null },
    )
    const n2 = takeNote(back!).note!
    assert.match(n2, /\(Codex\)/)
    assert.match(n2, /added "Mine"/)
  } finally {
    delete process.env.TASK_PANE_HOME
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('a handoff skips tasks the receiver already has, and hangs their new subtasks under its own', () => {
  let a = freshSession('codex', 'a')
  a = edit(a, { op: 'add', text: 'Ship it', after: null, asChild: false }, id)
  a = edit(a, { op: 'add', text: 'Tag', after: a.tasks[0]!.id, asChild: true }, id)
  let b = freshSession('pi', 'b')
  b = edit(b, { op: 'add', text: 'ship it', after: null, asChild: false }, id)
  const got = receiveHandoff(b, a, null, id)
  assert.deepEqual(
    got.tasks.map(t => [t.text, t.parent === null ? null : got.tasks.find(p => p.id === t.parent)?.text]),
    [
      ['ship it', null],
      ['Tag', 'ship it'],
    ],
  )
})

test('take and give: same words for every agent, aliases, pickers and plain answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  process.env.TASK_PANE_HOME = dir
  const { takeList, giveList, handoffChoices, choiceLabel, agentName } = await import('../src/node.ts')
  try {
    assert.equal(agentName('Claude'), 'claude-code')
    assert.equal(agentName('agy'), 'antigravity')
    update('codex', 'cx', s => ({
      ...edit(
        { ...s, cwd: work, title: 'Release prep' },
        { op: 'add', text: 'Tag it', after: null, asChild: false },
        id,
      ),
      pending: [],
    }))
    update('pi', 'p', s => ({ ...s, cwd: work }))
    const me = { harness: 'pi', session: 'p', cwd: work }
    const c = handoffChoices(me, work)
    assert.equal(c.mode, 'take')
    assert.match(choiceLabel(c.options[0]!), /^Codex "Release prep" \(/)
    assert.equal((await takeList(me, 'opencode')).text, 'No unfinished OpenCode task list in this folder to take over.')
    const t = await takeList(me, 'codex', { ask: async () => ({ text: '- tagged nothing yet' }) })
    assert.equal(t.text, "Took over Codex's list (1 task). The agent will see it at its next step.")
    assert.equal(t.session?.handoff?.summary, '- tagged nothing yet')
    assert.equal(handoffChoices(me, work).mode, 'give')
    const g = await giveList(me, 'codex')
    assert.equal(g.text, 'Gave this list to Codex. It will see it at its next step.')
    assert.equal(
      (await giveList(me, 'opencode')).text,
      'No OpenCode session in this folder yet. Start it here first, then give the list (or take it from there).',
    )
  } finally {
    delete process.env.TASK_PANE_HOME
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('a list handed to a session that was since deleted can be taken again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-'))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  process.env.TASK_PANE_HOME = dir
  const { takeable, sessionPath: sp } = await import('../src/node.ts')
  try {
    update('codex', 'gone', s => ({ ...s, cwd: work }))
    update('claude-code', 'cc', s => ({
      ...edit({ ...s, cwd: work }, { op: 'add', text: 'A', after: null, asChild: false }, id),
      handedTo: { harness: 'codex', session: 'gone', at: 1 },
    }))
    assert.equal(takeable(work).length, 0)
    fs.rmSync(sp('codex', 'gone'))
    assert.deepEqual(
      takeable(work).map(s => s.session),
      ['cc'],
    )
  } finally {
    delete process.env.TASK_PANE_HOME
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('a turn that ends with a written plan runs the tracker, even without tools', () => {
  const { gate: g0 } = { gate: freshGate() }
  const plan = 'Here is the plan:\n\n1. Read the parser\n2. Fix the bug\n3. Run the tests'
  assert.equal(gate(g0, 'turnEnd', 1, { reply: plan }).isDue, true)
  assert.equal(gate(g0, 'turnEnd', 1, { reply: '- [ ] one\n- [x] two' }).isDue, true)
  assert.equal(gate(g0, 'turnEnd', 1, { reply: 'Sure, sounds good.\n- just one point' }).isDue, false)
  assert.equal(gate(g0, 'turnEnd', 1).isDue, false)
})
