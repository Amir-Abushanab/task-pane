// Taking a list over at session start is opt-in: these tests turn it on.
process.env.TASK_PANE_CARRY_HOURS = '6'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { visibleWidth } from '@earendil-works/pi-tui'
import { digestEvents, edit, type Session } from '@task-pane/core'
import { load, update } from '@task-pane/core/node'
import { taskPane } from '../src/index.ts'
import { EventLog, NOTE_TYPE, SNAPSHOT_TYPE, snapshotFromBranch } from '../src/convert.ts'
import { pickTrackerModel, type ModelLike } from '../src/model.ts'
import { actionFor, readKey } from '../src/keys.ts'
import { renderPane, renderCompact, type Styler } from '../src/view.ts'
import { Controller } from '../src/controller.ts'
import { TaskPane } from '../src/pane.ts'

// --- A fake pi ----------------------------------------------------------------

const plain: Styler = {
  fg: (_c, s) => s,
  bg: (_c, s) => `\x1b[7m${s}\x1b[27m`,
  bold: s => `*${s}*`,
  strikethrough: s => s,
}

const model = (provider: string, id: string, input = 1, output = 5): ModelLike => ({
  provider,
  id,
  input: ['text'],
  cost: { input, output },
})
const MAIN = model('anthropic', 'claude-opus-5-5', 5, 25)
const MODELS = [
  MAIN,
  model('anthropic', 'claude-haiku-4-5-20251001', 1, 5),
  model('anthropic', 'claude-haiku-5-5', 1, 5),
  model('openai', 'gpt-mini', 0.1, 0.4),
]

type Handler = (e: any, ctx: any) => any

class FakePi {
  handlers = new Map<string, Handler[]>()
  sent: { message: any; options: any }[] = []
  entries: { customType: string; data: any }[] = []
  usage: any[] = []
  commands = new Map<string, any>()
  shortcuts = new Map<string, any>()
  on(name: string, h: Handler) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), h])
    return () => {}
  }
  registerFlag() {}
  getFlag() {
    return undefined
  }
  registerShortcut(k: string, o: any) {
    this.shortcuts.set(k, o)
  }
  registerCommand(n: string, o: any) {
    this.commands.set(n, o)
  }
  sendMessage(message: any, options: any) {
    this.sent.push({ message, options })
  }
  appendEntry(customType: string, data: any) {
    this.entries.push({ customType, data })
    branch.push({ type: 'custom', customType, data })
  }
  appendUsage(r: any) {
    this.usage.push(r)
  }
  getSessionName() {
    return undefined
  }
  async emit(name: string, e: any = {}) {
    let out
    for (const h of this.handlers.get(name) ?? []) out = (await h({ type: name, ...e }, ctx)) ?? out
    return out
  }
}

let branch: any[] = []
let idle = true
let sessionId = 'sess-1'
let answers: (string | (() => Promise<string>))[] = []
let prompts: string[] = []
let used: string[] = []

const registry = {
  getAvailable: () => MODELS,
  find: (p: string, id: string) => MODELS.find(m => m.provider === p && m.id === id),
  streamSimple: (m: ModelLike, context: any, _o: any) => {
    prompts.push(context.messages[0].content)
    used.push(`${m.provider}/${m.id}`)
    const next = answers.shift() ?? '{"add":[],"status":{},"remove":[]}'
    return {
      result: async () => ({
        role: 'assistant',
        content: [{ type: 'text', text: typeof next === 'string' ? next : await next() }],
        stopReason: 'stop',
        provider: m.provider,
        model: m.id,
        usage: {
          input: 1000,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1050,
          cost: { input: 0.001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0012 },
        },
      }),
    }
  },
}

const ctx: any = {
  cwd: '/tmp/project',
  hasUI: false,
  mode: 'print',
  isIdle: () => idle,
  sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
  modelRegistry: registry,
  model: MAIN,
  ui: {},
}

let now = 1_000_000
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))

function boot(opt: Record<string, unknown> = {}) {
  const pi = new FakePi()
  taskPane({ pollMs: 0, trackDelayMs: 0, editSettleMs: 1500, snapshotDelayMs: 0, now: () => now, ...opt })(pi as any)
  return pi
}

const stored = (): Session => load('pi', sessionId)

beforeEach(() => {
  process.env.TASK_PANE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pi-'))
  branch = []
  idle = true
  sessionId = 'sess-1'
  answers = []
  prompts = []
  used = []
  now = 1_000_000
})

const userMsg = (text: string) => ({ role: 'user', content: text, timestamp: 1 })
const toolTurn = (id: string, name: string, args: object) => ({
  role: 'assistant',
  content: [
    { type: 'text', text: 'On it.' },
    { type: 'toolCall', id, name, arguments: args },
  ],
})
const toolResult = (id: string, name: string, text: string) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  content: [{ type: 'text', text }],
  isError: false,
})

/** One user prompt and one tool call, up to the tracker's first run. */
async function promptAndTool(pi: FakePi, text = 'add a --priority flag to todo.js') {
  idle = false
  const r = await pi.emit('before_agent_start', { messageType: 'user', prompt: text })
  await pi.emit('message_end', { message: userMsg(text) })
  await pi.emit('message_end', { message: toolTurn('c1', 'edit', { path: 'todo.js' }) })
  await pi.emit('message_end', { message: toolResult('c1', 'edit', 'ok') })
  await pi.emit('tool_execution_end', { toolCallId: 'c1', toolName: 'edit', isError: false })
  await tick()
  return r
}

// --- Pure parts -----------------------------------------------------------------

test('the tracker model is the newest cheap tier of the current provider', () => {
  assert.equal(pickTrackerModel(registry as any, MAIN)?.id, 'claude-haiku-5-5')
  assert.equal(pickTrackerModel(registry as any, MAIN, 'openai/gpt-mini')?.id, 'gpt-mini')
  assert.equal(pickTrackerModel(registry as any, MAIN, 'claude-haiku-4-5-20251001')?.id, 'claude-haiku-4-5-20251001')
  // Nothing cheaper on its provider: the current model itself.
  const solo = model('local', 'qwen-coder', 0, 0)
  assert.equal(pickTrackerModel({ ...registry, getAvailable: () => [solo] } as any, solo)?.id, 'qwen-coder')
  assert.equal(pickTrackerModel(registry as any, undefined), undefined)
})

test('pi messages become events, each tool result under its call', () => {
  const log = new EventLog()
  log.add(userMsg('fix the build'))
  log.add(toolTurn('a', 'bash', { command: 'npm test' }))
  log.add({ role: 'custom', customType: NOTE_TYPE, content: 'ignored' })
  log.add(toolResult('a', 'bash', '3 failing'))
  log.add({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'Fixed.' },
    ],
  })
  assert.deepEqual(
    log.events.map(e => e.kind),
    ['user', 'agent', 'tool', 'agent'],
  )
  const d = digestEvents(log.events)
  assert.match(d, /Agent ran bash: \{"command":"npm test"\}\n {2}result: 3 failing/)
  assert.equal(log.lastReply, 'Fixed.')
})

test('the last snapshot on the branch is the list', () => {
  const t = (id: string, text: string) => ({
    id,
    text,
    status: 'pending',
    parent: null,
    by: 'agent',
    isStatusLocked: false,
    isCollapsed: false,
  })
  assert.equal(snapshotFromBranch([{ type: 'message', message: userMsg('x') }]), null)
  const got = snapshotFromBranch([
    { type: 'custom', customType: SNAPSHOT_TYPE, data: { tasks: [t('a', 'One')] } },
    { type: 'custom', customType: 'other', data: { tasks: [] } },
    { type: 'custom', customType: SNAPSHOT_TYPE, data: { tasks: [t('a', 'One'), t('b', 'Two')] } },
  ])
  assert.deepEqual(
    got?.map(x => x.text),
    ['One', 'Two'],
  )
})

test('terminal keys map to the core bindings', () => {
  const cases: [string, string | null][] = [
    ['\x1b[A', 'up'],
    ['j', 'down'],
    ['K', 'reorder-up'],
    ['\x1b[1;3A', 'reorder-up'],
    ['\x1b[1;2B', 'reorder-down'],
    ['\x1b\x1b[A', 'reorder-up'],
    ['\t', 'nest'],
    ['\x1b[Z', 'lift'],
    [' ', 'check'],
    ['\r', 'edit'],
    ['a', 'add'],
    ['A', 'add-sub'],
    ['\x1b[97;2u', 'add-sub'],
    ['\x7f', 'delete'],
    ['n', 'next'],
    ['u', 'undo'],
    ['h', 'hide-done'],
    ['C', 'clear'],
    ['g', 'top'],
    ['G', 'bottom'],
    ['\x1b[D', 'fold'],
    ['z', null],
  ]
  for (const [data, want] of cases) assert.equal(actionFor(data), want, JSON.stringify(data))
  assert.deepEqual(readKey('\x1b[1;3A'), { key: 'up', ctrl: false, shift: false, meta: true })
})

test('the overlay fits its width, scrolls to the cursor, and shows help when focused', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: `t${i}`,
    depth: i % 3 === 2 ? 1 : 0,
    text: `Task number ${i} with a fairly long description that will not fit`,
    status: (i < 5 ? 'done' : i === 5 ? 'active' : 'pending') as 'done' | 'active' | 'pending',
    kids: 0,
    kidsDone: 0,
    isCollapsed: false,
    by: 'agent' as const,
    isNew: i === 6,
  }))
  const base = {
    rows,
    done: 5,
    total: 30,
    focused: true,
    cursor: 25,
    editing: null,
    status: '2 edits queued',
    hideDone: false,
    isMac: true,
  }
  const { lines } = renderPane(base, 36, 20, plain)
  assert.ok(lines.length <= 20)
  for (const l of lines) assert.ok(visibleWidth(l) <= 36, l)
  assert.match(lines[0]!, /Tasks 5\/30/)
  assert.ok(
    lines.some(l => l.includes('\x1b[7m') && l.includes('Task number 25')),
    'cursor row is visible and selected',
  )
  assert.ok(lines.some(l => l.includes('more')))
  assert.ok(lines.some(l => l.includes('esc back')))
  assert.ok(
    renderPane({ ...base, focused: false, cursor: 0 }, 40, 40, plain).lines.some(l => l.includes('*Task number 6')),
    'new task bold',
  )
  const compact = renderCompact(rows, 5, 30, 60, plain, 3)
  assert.equal(compact.length, 4)
  assert.match(compact[1]!, /Task number 5/)
})

// --- The extension against a fake pi -----------------------------------------------

test('a tool call runs the tracker; the list lands in the shared session file', async () => {
  const pi = boot()
  await pi.emit('session_start', { reason: 'startup' })
  assert.deepEqual(stored().tasks, [], 'written empty at start, so the terminal pane can see the session')
  answers.push(
    '{"add":[{"ref":"n1","text":"Add --priority flag","status":"active"},{"ref":"n2","text":"Run the tests"}],"status":{},"remove":[]}',
  )
  await promptAndTool(pi)
  const s = stored()
  assert.deepEqual(
    s.tasks.map(t => t.text),
    ['Add --priority flag', 'Run the tests'],
  )
  assert.equal(s.tasks[0]!.isNew, true)
  assert.equal(s.isWorking, true)
  assert.equal(s.cwd, '/tmp/project')
  assert.equal(s.title, 'add a --priority flag to todo.js')
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tracker.model, 'anthropic/claude-haiku-5-5')
  assert.deepEqual(used, ['anthropic/claude-haiku-5-5'])
  assert.match(prompts[0]!, /Agent ran edit/)

  // The step boundary mirrors the list into pi's session.
  const out = await pi.emit('turn_end', { outcome: 'completed', entries: [], toolResults: [{}] })
  assert.equal(out.entries.length, 1)
  assert.equal(out.entries[0].type, 'custom')
  assert.equal(out.entries[0].customType, SNAPSHOT_TYPE)
  assert.equal(out.continue, undefined)

  // The turn ends: the tracker runs once more with the final reply, and spend is recorded.
  answers.push('{"add":[],"status":{},"remove":[]}')
  await pi.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Added the flag.' }] } })
  idle = true
  await pi.emit('agent_settled', { aborted: false })
  await tick()
  assert.equal(stored().isWorking, false)
  assert.match(prompts[1]!, /latest reply:\nAdded the flag\./)
  assert.equal(stored().tracker.runs, 2)
  // Spend goes into pi's usage totals once idle: the mid-turn run's at settle, the last one after it.
  assert.equal(
    pi.usage.every(u => u.kind === 'task-pane' && u.model === 'claude-haiku-5-5'),
    true,
  )
  assert.equal(
    pi.usage.reduce((n, u) => n + u.usage.input, 0),
    2000,
  )
})

test("the tmux pane's edits reach the agent as one note at its next step", async () => {
  const pi = boot()
  await pi.emit('session_start', { reason: 'startup' })
  answers.push(
    '{"add":[{"ref":"a","text":"Write the parser"},{"ref":"b","text":"Write the docs"}],"status":{},"remove":[]}',
  )
  await promptAndTool(pi)
  const [a, b] = stored().tasks
  // The pane writes two edits into the file.
  update('pi', sessionId, s => edit(edit(s, { op: 'toggle', id: b!.id }), { op: 'down', id: a!.id }))
  // Too fresh: the next step goes without them, so a burst of edits stays one note.
  let out = await pi.emit('turn_end', { outcome: 'completed', entries: [], toolResults: [{}] })
  assert.ok(!out?.entries?.some((e: any) => e.type === 'custom_message'))
  now += 2000
  out = await pi.emit('turn_end', {
    outcome: 'completed',
    entries: [{ type: 'custom', customType: 'someone-else' }],
    toolResults: [{}],
  })
  const notes = out.entries.filter((e: any) => e.type === 'custom_message')
  assert.equal(notes.length, 1)
  assert.equal(out.entries[0].customType, 'someone-else', "other extensions' drafts are kept")
  assert.equal(notes[0].customType, NOTE_TYPE)
  assert.equal(notes[0].display, false)
  assert.match(notes[0].content, /checked off "Write the docs"/)
  assert.match(notes[0].content, /moved "Write the parser" after "Write the docs"/)
  assert.deepEqual(stored().pending, [])
  // Nothing left: the next boundary adds no note.
  out = await pi.emit('turn_end', { outcome: 'completed', entries: [], toolResults: [{}] })
  assert.ok(!out?.entries?.some((e: any) => e.type === 'custom_message'))
})

test('at the last step a plain edit waits for the next prompt; "do next" wakes the agent', async () => {
  const pi = boot()
  await pi.emit('session_start', { reason: 'startup' })
  answers.push('{"add":[{"ref":"a","text":"Step one"},{"ref":"b","text":"Step two"}],"status":{},"remove":[]}')
  await promptAndTool(pi)
  const [, b] = stored().tasks
  update('pi', sessionId, s => edit(s, { op: 'edit', id: b!.id, text: 'Step two, carefully' }))
  now += 5000
  let out = await pi.emit('agent_before_settle', { outcome: 'completed', entries: [] })
  assert.ok(!out?.entries?.some((e: any) => e.type === 'custom_message'), 'held for the next prompt')
  idle = true
  await pi.emit('agent_settled', { aborted: false })
  const r = await pi.emit('before_agent_start', { messageType: 'user', prompt: 'go on' })
  assert.equal(r.message.customType, NOTE_TYPE)
  assert.match(r.message.content, /reworded "Step two" to "Step two, carefully"/)

  // "do next" is urgent: it goes at the final boundary and asks pi for one more step.
  idle = false
  update('pi', sessionId, s => edit(s, { op: 'next', id: s.tasks[1]!.id }))
  out = await pi.emit('turn_end', { outcome: 'completed', entries: [], toolResults: [] })
  assert.equal(out.continue, true)
  assert.match(
    out.entries.find((e: any) => e.type === 'custom_message').content,
    /wants "Step two, carefully" done next/,
  )
  // An aborted step delivers nothing.
  update('pi', sessionId, s => edit(s, { op: 'toggle', id: s.tasks[0]!.id }))
  assert.equal(await pi.emit('turn_end', { outcome: 'aborted', entries: [], toolResults: [] }), undefined)
})

test('an edit made while the tracker is out survives its answer', async () => {
  const pi = boot()
  await pi.emit('session_start', { reason: 'startup' })
  answers.push('{"add":[{"ref":"a","text":"First"}],"status":{},"remove":[]}')
  await promptAndTool(pi)
  const first = stored().tasks[0]!
  let release!: () => void
  answers.push(
    () =>
      new Promise<string>(
        r => (release = () => r(`{"add":[{"ref":"b","text":"Second"}],"status":{"${first.id}":"active"},"remove":[]}`)),
      ),
  )
  // The gate wants 4 tools and 30 s before the next run.
  now += 31_000
  for (let i = 0; i < 4; i++) await pi.emit('tool_execution_end', { toolCallId: `x${i}` })
  await tick()
  update('pi', sessionId, s => edit(s, { op: 'add', text: 'Mine', after: null, asChild: false }))
  release()
  await tick()
  const texts = stored().tasks.map(t => t.text)
  assert.deepEqual(texts.sort(), ['First', 'Mine', 'Second'])
  assert.equal(stored().tasks.find(t => t.text === 'First')!.status, 'active')
})

test("a fork starts from the list its branch had; /tree switches to the other branch's list", async () => {
  const t = (id: string, text: string) => ({
    id,
    text,
    status: 'pending',
    parent: null,
    by: 'agent',
    isStatusLocked: false,
    isCollapsed: false,
  })
  branch = [
    { type: 'message', message: userMsg('plan it') },
    { type: 'custom', customType: SNAPSHOT_TYPE, data: { tasks: [t('a', 'Old plan')] } },
  ]
  sessionId = 'fork-1'
  const pi = boot()
  await pi.emit('session_start', { reason: 'fork' })
  assert.deepEqual(
    stored().tasks.map(x => x.text),
    ['Old plan'],
  )
  assert.equal(stored().title, 'plan it')

  branch = [
    { type: 'message', message: userMsg('plan it') },
    { type: 'custom', customType: SNAPSHOT_TYPE, data: { tasks: [t('b', 'Other plan'), t('c', 'More')] } },
  ]
  update('pi', sessionId, s => edit(s, { op: 'toggle', id: 'a' }))
  await pi.emit('session_tree', { newLeafId: 'x', oldLeafId: 'y' })
  const s = stored()
  assert.deepEqual(
    s.tasks.map(x => x.text),
    ['Other plan', 'More'],
  )
  assert.deepEqual(s.pending, [], "the other branch's queued edits are dropped")
})

test('resume reads the session file, the newest copy', async () => {
  update('pi', sessionId, s => ({
    ...edit({ ...s, isWorking: true }, { op: 'add', text: 'From the pane', after: null, asChild: false }),
  }))
  const pi = boot()
  await pi.emit('session_start', { reason: 'resume' })
  const s = stored()
  assert.deepEqual(
    s.tasks.map(x => x.text),
    ['From the pane'],
  )
  assert.equal(s.isWorking, false, 'a crashed run is not left working')
  // Idle edits are mirrored into pi's session.
  idle = true
  await pi.emit('session_shutdown', { reason: 'quit' })
  assert.equal(pi.entries.at(-1)?.customType, SNAPSHOT_TYPE)
})

test('a tracker failure is recorded, not thrown', async () => {
  const pi = boot()
  await pi.emit('session_start', { reason: 'startup' })
  answers.push(() => Promise.reject(new Error('401 no credentials')))
  await promptAndTool(pi)
  assert.match(stored().tracker.lastError ?? '', /401/)
  assert.equal(stored().tracker.runningSince, null)
})

test('the overlay edits the list with the core keys', async () => {
  const pi = new FakePi()
  const c = new Controller(pi as any, { pollMs: 0, trackDelayMs: 0, snapshotDelayMs: 0, now: () => now })
  c.start(ctx)
  let blurred = false
  const tui: any = { requestRender() {}, terminal: { rows: 40, columns: 140 } }
  const pane = new TaskPane(c, tui, plain, () => (blurred = true))
  pane.focused = true
  const type = (s: string) => {
    for (const ch of s) pane.handleInput(ch)
  }
  type('a')
  type('Write the parser')
  pane.handleInput('\r')
  type('a')
  type('Write the docs')
  pane.handleInput('\r')
  assert.deepEqual(
    c.s.tasks.map(t => t.text),
    ['Write the parser', 'Write the docs'],
  )
  assert.equal(pane.cursor, 1)
  pane.handleInput('\t') // nest the docs under the parser
  assert.equal(c.s.tasks[1]!.parent, c.s.tasks[0]!.id)
  pane.handleInput('\x1b[Z') // and lift it back out
  assert.equal(c.s.tasks[1]!.parent, null)
  pane.handleInput('K') // reorder up
  assert.deepEqual(
    c.s.tasks.map(t => t.text),
    ['Write the docs', 'Write the parser'],
  )
  assert.equal(pane.cursor, 0, 'the cursor follows the moved task')
  pane.handleInput(' ')
  assert.equal(c.s.tasks[0]!.status, 'done')
  pane.handleInput('\r')
  type(' well')
  pane.handleInput('\r')
  assert.equal(c.s.tasks[0]!.text, 'Write the docs well')
  pane.handleInput('u')
  assert.equal(c.s.tasks[0]!.text, 'Write the docs')
  pane.handleInput('j')
  pane.handleInput('\x7f')
  assert.deepEqual(
    c.s.tasks.map(t => t.text),
    ['Write the docs'],
  )
  const lines = pane.render(42)
  assert.match(lines[0]!, /Tasks 1\/1/)
  assert.ok(stored().pending.length >= 5, 'every edit is queued for the agent')
  pane.handleInput('\x1b')
  assert.equal(blurred, true)
  c.stop()
})

test('the extension registers its command and shortcut, and stays quiet without a UI', async () => {
  const pi = boot({ key: 'alt+t' })
  assert.ok(pi.commands.has('tasks'))
  assert.ok(pi.shortcuts.has('alt+t'))
  await pi.emit('session_start', { reason: 'startup' })
  const cmd = pi.commands.get('tasks')
  await cmd.handler('sync', ctx)
  await tick()
  assert.equal(stored().tracker.runs, 1, 'a manual sync runs even with nothing due')
  assert.deepEqual(cmd.getArgumentCompletions('s'), [
    { value: 'show', label: 'show' },
    { value: 'sync', label: 'sync' },
    { value: 'status', label: 'status' },
  ])
})

test("a new pi session takes over the folder's unfinished Claude Code list, summary included, and tells the agent first", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  try {
    update('claude-code', 'cc', s => ({
      ...edit({ ...s, cwd: work }, { op: 'add', text: 'Ship the release', after: null, asChild: false }),
      pending: [],
    }))
    answers.push('- The changelog is written; tagging is left')
    const c = new Controller(new FakePi() as any, { pollMs: 0, trackDelayMs: 0, snapshotDelayMs: 0, now: () => now })
    c.start({ ...ctx, cwd: work })
    assert.deepEqual(
      c.s.tasks.map(t => t.text),
      ['Ship the release'],
    )
    await c.writeHandoffSummary()
    await tick()
    c.start({ ...ctx, cwd: work })
    const msg = c.onPrompt('go on', true)
    assert.match(msg?.content ?? '', /from another coding agent \(Claude Code\)/)
    assert.match(msg?.content ?? '', /Progress so far:\n- The changelog is written/)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test("/tasks take and give, and H through pi's own pick list", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pi-take-'))
  process.env.TASK_PANE_CARRY_HOURS = '0'
  try {
    update('codex', 'cx', s => ({
      ...edit({ ...s, cwd: work, title: 'Release prep' }, { op: 'add', text: 'Tag it', after: null, asChild: false }),
      pending: [],
    }))
    const offered: string[][] = []
    const c = new Controller(new FakePi() as any, { pollMs: 0, trackDelayMs: 0, snapshotDelayMs: 0, now: () => now })
    c.start({
      ...ctx,
      cwd: work,
      hasUI: true,
      ui: { select: async (_t: string, o: string[]) => (offered.push(o), o[0]) },
    })
    assert.equal(await c.move('take', 'opencode'), 'No unfinished OpenCode task list in this folder to take over.')
    answers.push('- nothing tagged yet')
    assert.equal(await c.pickMove(), "Took over Codex's list (1 task). The agent will see it at its next step.")
    assert.match(offered[0]![0]!, /^Codex "Release prep"/)
    assert.deepEqual(
      c.s.tasks.map(t => t.text),
      ['Tag it'],
    )
    assert.equal(c.s.handoff?.summary, '- nothing tagged yet')
    update('claude-code', 'cc', s => ({ ...s, cwd: work }))
    assert.equal(await c.move('give', 'claude'), 'Gave this list to Claude Code. It will see it at its next step.')
  } finally {
    process.env.TASK_PANE_CARRY_HOURS = '6'
    fs.rmSync(work, { recursive: true, force: true })
  }
})
