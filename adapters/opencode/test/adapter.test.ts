// The adapter against a fake OpenCode: hooks and events in, the session
// file and synthetic messages out. Runs on Node (node --test).
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import type { Host } from '../src/adapter.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-oc-test-'))
process.env.TASK_PANE_HOME = tmp
// These tests share one folder: carrying lists over between them is tested on its own.
process.env.TASK_PANE_CARRY_HOURS = '0'
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))

const { edit } = await import('@task-pane/core')
const { load, update } = await import('@task-pane/core/node')
const { applyAnswer, createAdapter } = await import('../src/adapter.ts')
const { toolEvent, messageEvents } = await import('../src/map.ts')

type Synth = Parameters<Host['synthetic']>[0]

function fakeHost(over: Partial<Host> = {}) {
  const sent: Synth[] = []
  const asked: { prompt: string; model: string }[] = []
  let answer = '{"add":[{"text":"Write the parser"},{"text":"Run the tests"}],"status":{},"remove":[]}'
  const host: Host = {
    synthetic: async i => {
      sent.push(i)
      return {}
    },
    generate: async i => {
      asked.push({ prompt: i.prompt, model: `${i.model.providerID}/${i.model.id}` })
      return { text: answer }
    },
    models: async () => [
      { providerID: 'acme', id: 'acme-large', cost: [{ input: 3, output: 15 }] },
      { providerID: 'acme', id: 'acme-flash', cost: [{ input: 0.1, output: 0.4 }] },
    ],
    defaultModel: async () => ({ providerID: 'acme', id: 'acme-large' }),
    session: async id => ({ id, title: 'A session', ...(id.startsWith('child') ? { parentID: 'root' } : {}) }),
    ...over,
  }
  return { host, sent, asked, setAnswer: (a: string) => (answer = a) }
}

let clock = 1_000_000
const now = () => clock
let sid = ''
let n = 0
beforeEach(() => {
  sid = `ses_${++n}`
  clock += 100_000
})
afterEach(() => {})

test('a prompt, a tool call and the end of a turn fill the session file', async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now, cwd: tmp })
  await a.prompt(sid, 'Build a parser and test it')
  let s = load('opencode', sid)
  assert.equal(s.isWorking, true)
  assert.equal(s.cwd, tmp)
  assert.equal(s.title, 'A session')

  // The first tool call of a turn runs the tracker.
  await a.tool(sid, { kind: 'tool', name: 'write', input: { path: 'parser.ts' }, output: 'ok' })
  await a.settle()
  s = load('opencode', sid)
  assert.deepEqual(
    s.tasks.map(t => t.text),
    ['Write the parser', 'Run the tests'],
  )
  assert.ok(
    s.tasks.every(t => t.isNew),
    'added during a turn: new until the person looks',
  )
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tracker.model, 'acme/acme-flash', 'a cheap model of the session provider')
  assert.match(f.asked[0]!.prompt, /Agent ran write/)
  assert.match(f.asked[0]!.prompt, /User: Build a parser/)

  // A second tool call soon after does not.
  await a.tool(sid, { kind: 'tool', name: 'shell', input: { command: 'ls' }, output: 'x' })
  await a.settle()
  assert.equal(f.asked.length, 1)

  // The end of a turn that used tools does, with the final reply.
  f.setAnswer('{"add":[],"status":{"' + s.tasks[0]!.id + '":"done"},"remove":[]}')
  await a.text(sid, 'I wrote the parser.')
  await a.ended(sid)
  await a.settle()
  s = load('opencode', sid)
  assert.equal(s.isWorking, false)
  assert.equal(s.tasks[0]!.status, 'done')
  assert.match(f.asked[1]!.prompt, /I wrote the parser/)

  // The next prompt: what the tracker added has been seen.
  await a.prompt(sid, 'Thanks')
  assert.ok(load('opencode', sid).tasks.every(t => !t.isNew))
})

test('subagent sessions are left alone', async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now })
  await a.prompt('child_1', 'do a part')
  await a.tool('child_1', { kind: 'tool', name: 'read', input: {} })
  await a.settle()
  assert.equal(f.asked.length, 0)
  assert.equal(fs.existsSync(path.join(tmp, 'sessions', 'opencode', 'child_1.json')), false)
})

test('edits made while the tracker runs are kept', async () => {
  let release: () => void = () => {}
  const gateP = new Promise<void>(r => (release = r))
  const f = fakeHost()
  f.host.generate = async () => {
    await gateP
    return { text: '{"add":[{"text":"Tracked task"}],"status":{},"remove":[]}' }
  }
  const a = createAdapter(f.host, { now })
  await a.prompt(sid, 'go')
  await a.tool(sid, { kind: 'tool', name: 'x' })
  // The person adds a task mid-call (from the tmux pane or the panel).
  update('opencode', sid, s => edit(s, { op: 'add', text: 'My own task', after: null, asChild: false }))
  release()
  await a.settle()
  const s = load('opencode', sid)
  assert.deepEqual(s.tasks.map(t => t.text).sort(), ['My own task', 'Tracked task'])
  assert.equal(s.tracker.runningSince, null)
})

test('a model that fails or hangs gives way to the next one', async () => {
  const f = fakeHost()
  const tried: string[] = []
  f.host.generate = async i => {
    tried.push(i.model.id)
    if (i.model.id === 'acme-flash') return new Promise(() => {}) // never answers
    return { text: '{"add":[{"text":"From the fallback"}],"status":{},"remove":[]}' }
  }
  const a = createAdapter(f.host, { now, askTimeoutMs: 50 })
  await a.prompt(sid, 'go')
  await a.tool(sid, { kind: 'tool', name: 'x' })
  await a.settle()
  assert.deepEqual(tried, ['acme-flash', 'acme-large'])
  assert.deepEqual(
    load('opencode', sid).tasks.map(t => t.text),
    ['From the fallback'],
  )
})

test('a tracker error is recorded, the list kept', async () => {
  const f = fakeHost({ generate: async () => Promise.reject(new Error('no credit')) })
  const a = createAdapter(f.host, { now })
  await a.prompt(sid, 'go')
  await a.tool(sid, { kind: 'tool', name: 'x' })
  await a.settle()
  const s = load('opencode', sid)
  assert.match(s.tracker.lastError ?? '', /no credit/)
  assert.equal(s.tracker.runningSince, null)
})

test("the person's edits reach a working agent once, debounced, as one steered note", async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now, debounceMs: 1500 })
  await a.prompt(sid, 'go')
  update('opencode', sid, s => edit(s, { op: 'add', text: 'First', after: null, asChild: false }))
  a.poll()
  assert.equal(f.sent.length, 0, 'waits for more edits')
  clock += 800
  update('opencode', sid, s => edit(s, { op: 'add', text: 'Second', after: null, asChild: false }))
  a.poll()
  clock += 1000
  a.poll()
  assert.equal(f.sent.length, 0, 'the second edit restarted the wait')
  clock += 600
  a.poll()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(f.sent.length, 1)
  const m = f.sent[0]!
  assert.equal(m.sessionID, sid)
  assert.equal(m.delivery, 'steer')
  assert.equal(m.resume, false)
  assert.match(m.text, /added "First"/)
  assert.match(m.text, /added "Second"/)
  assert.equal(m.description, 'task-pane: 2 edits to the task list')
  assert.deepEqual(load('opencode', sid).pending, [])
  clock += 5000
  a.poll()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(f.sent.length, 1, 'delivered once')
})

test('an idle agent gets queued edits with the next prompt; urgent ones at once', async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now })
  await a.prompt(sid, 'go')
  await a.ended(sid)
  update('opencode', sid, s => edit(s, { op: 'add', text: 'Later', after: null, asChild: false }))
  clock += 10_000
  a.poll()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(f.sent.length, 0, 'held while idle')
  await a.prompt(sid, 'next thing')
  assert.equal(f.sent.length, 1, 'sent with the prompt')

  update('opencode', sid, s => edit(s, { op: 'add', text: 'Other', after: null, asChild: false }))
  // (Core drops "do next" on a task that is already first: pick the second.)
  const id = load('opencode', sid).tasks.at(-1)!.id
  update('opencode', sid, s => edit(s, { op: 'next', id }))
  a.poll()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(f.sent.length, 2, '"do next" goes at once')
  assert.match(f.sent[1]!.text, /done next/)
})

test('a failed delivery puts the edits back', async () => {
  const f = fakeHost({ synthetic: async () => Promise.reject(new Error('gone')) })
  const a = createAdapter(f.host, { now })
  await a.prompt(sid, 'go')
  update('opencode', sid, s => edit(s, { op: 'add', text: 'Keep me', after: null, asChild: false }))
  assert.equal(await a.deliver(sid), false)
  const s = load('opencode', sid)
  assert.deepEqual(s.pending, ['added "Keep me"'])
  assert.equal(s.isPendingStructural, true)
})

test('a session edited before this process saw it is picked up and its urgent edits sent', async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now: Date.now, cwd: tmp })
  // Written by an earlier OpenCode (or the tmux pane) for this directory.
  update('opencode', sid, s => ({
    ...edit({ ...s, cwd: tmp }, { op: 'add', text: 'Do it', after: null, asChild: false }),
    isPendingUrgent: true,
  }))
  a.poll()
  for (let i = 0; i < 20 && !f.sent.length; i++) {
    await new Promise(r => setTimeout(r, 5))
    a.poll()
  }
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0]!.sessionID, sid)
})

test('catching up from stored messages', async () => {
  const f = fakeHost({
    context: async () => [
      { type: 'user', text: 'Make a CLI' },
      {
        type: 'assistant',
        content: [
          { type: 'text', text: 'On it.' },
          {
            type: 'tool',
            name: 'write',
            state: { status: 'completed', input: { path: 'cli.ts' }, content: [{ type: 'text', text: 'written' }] },
          },
          {
            type: 'tool',
            name: 'shell',
            state: { status: 'error', input: { command: 'npm t' }, error: { message: 'exit 1' } },
          },
        ],
      },
      { type: 'synthetic', text: 'ignored' },
    ],
  })
  const a = createAdapter(f.host, { now })
  const out = await a.command(sid, 'sync')
  assert.match(out, /0\/2 tasks/)
  const p = f.asked[0]!.prompt
  assert.match(p, /User: Make a CLI/)
  assert.match(p, /Agent ran write/)
  assert.match(p, /failed: exit 1/)
  assert.match(p, /The agent's latest reply:\nOn it\./)
})

test('/task-pane commands', async () => {
  const f = fakeHost()
  const a = createAdapter(f.host, { now })
  assert.equal(await a.command(sid, ''), 'No tasks yet.')
  await a.command(sid, 'sync')
  assert.equal(await a.command(sid, 'show'), '- [ ] Write the parser\n- [ ] Run the tests')
  assert.equal(await a.command(sid, 'hide-done'), 'Hiding finished tasks.')
  assert.equal(await a.command(sid, 'clear'), 'Cleared the task list.')
  assert.equal(load('opencode', sid).tasks.length, 0)
  assert.equal(await a.command(sid, 'send'), 'Sent your edits to the agent.')
  assert.match(f.sent[0]!.text, /cleared the whole task list/)
  assert.equal(await a.command(sid, 'send'), 'No edits to send.')
})

test('applyAnswer: an unreadable answer leaves the list and says so', () => {
  const s0 = load('opencode', 'unread')
  const s = applyAnswer(s0, 'sorry, no JSON here', 'm/x', 400)
  assert.equal(s.tracker.lastError, 'the tracker answer could not be read')
  assert.equal(s.tracker.inTokens, 100)
})

test('tool hook payloads become tool events', () => {
  assert.deepEqual(
    toolEvent({
      tool: 'shell',
      sessionID: 's',
      input: { command: 'ls' },
      status: 'completed',
      result: { content: [{ type: 'text', text: 'a\nb' }] },
    }),
    { kind: 'tool', name: 'shell', input: { command: 'ls' }, output: 'a\nb' },
  )
  assert.deepEqual(
    toolEvent({ tool: 'read', sessionID: 's', input: {}, status: 'error', error: { message: 'nope' } }),
    {
      kind: 'tool',
      name: 'read',
      input: {},
      output: 'nope',
      isError: true,
    },
  )
  assert.deepEqual(
    messageEvents([
      null,
      3,
      { type: 'assistant', content: [{ type: 'tool', name: 'x', state: { status: 'running', input: 1 } }] },
    ]),
    [{ kind: 'tool', name: 'x', input: 1 }],
  )
})

test("a new session takes over the folder's unfinished Codex list and sends the handoff with its summary at the first prompt", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-oc-work-'))
  process.env.TASK_PANE_CARRY_HOURS = '6'
  try {
    update('codex', 'cx', s => ({
      ...edit({ ...s, cwd: work }, { op: 'add', text: 'Fix the parser', after: null, asChild: false }),
      pending: [],
    }))
    const f = fakeHost()
    f.setAnswer('- The tokenizer is fixed; the parser still fails on nested lists')
    const a = createAdapter(f.host, { now, cwd: work })
    await a.prompt(sid, 'carry on')
    assert.deepEqual(
      load('opencode', sid).tasks.map(t => t.text),
      ['Fix the parser'],
    )
    assert.equal(load('codex', 'cx').handedTo?.harness, 'opencode')
    const note = JSON.stringify(f.sent)
    assert.match(note, /from another coding agent \(Codex\)/)
    assert.match(note, /Progress so far:\\n- The tokenizer is fixed/)
  } finally {
    process.env.TASK_PANE_CARRY_HOURS = '0'
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('/task-pane take and give move lists between agents in the folder, with the tracker model writing the summary', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-oc-take-'))
  try {
    update('pi', 'p1', s => ({
      ...edit({ ...s, cwd: work }, { op: 'add', text: 'Fix the parser', after: null, asChild: false }),
      pending: [],
    }))
    const f = fakeHost()
    f.setAnswer('- The tokenizer is fixed')
    const a = createAdapter(f.host, { now, cwd: work })
    assert.equal(await a.command(sid, 'take codex'), 'No unfinished Codex task list in this folder to take over.')
    assert.equal(
      await a.command(sid, 'take pi'),
      "Took over pi's list (1 task). The agent will see it at its next step.",
    )
    assert.equal(load('opencode', sid).handoff?.summary, '- The tokenizer is fixed')
    assert.equal(f.sent.length, 0, 'an idle agent is not woken')
    await a.prompt(sid, 'go')
    assert.match(JSON.stringify(f.sent), /from another coding agent \(pi\)/)
    update('claude-code', 'cc1', s => ({ ...s, cwd: work }))
    assert.equal(await a.command(sid, 'give claude'), 'Gave this list to Claude Code. It will see it at its next step.')
    assert.deepEqual(
      load('claude-code', 'cc1').tasks.map(t => t.text),
      ['Fix the parser'],
    )
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
