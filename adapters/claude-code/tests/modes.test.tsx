import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine, MockClock } from 'claude-code/testing'

import { estimateUsd, report, startCompare } from '../hooks/compare'
import { digest } from '../hooks/tree'

// A conversation as `$.session.messages({ as: 'api' })` answers it.
const MESSAGES = [
  { role: 'user', content: 'Add dark mode to the settings page' },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Plan: add a theme toggle, then wire it to CSS variables.' },
      { type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'rg theme src' } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'src/theme.ts' }] },
]

const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 }
const PLAN =
  '{"add":[{"ref":"a","text":"Add theme toggle"},{"text":"Wire CSS variables","parent":"a"}],"status":{},"remove":[]}'
const NOTHING = '{"add":[],"status":{},"remove":[]}'

type Calls = {
  fork: string[]
  haiku: string[]
  models: string[]
  clock: MockClock
  warm: { isWarm: boolean }
  register: { fails: number; tries: number }
}

/** The engine beneath the mod, with the two models answering from scripts. */
/** The next engine() session has no conversation yet. */
let isFreshSession = false
/** The panes open in the latest engine() session. */
let openPanes = new Set<string>()

function engine(
  on: On,
  fork: string[],
  haiku: string[],
  env: Record<string, string> = {},
  stored: Record<string, unknown> = {},
): Calls {
  const calls: Calls = {
    fork: [],
    haiku: [],
    models: [],
    clock: mock.clock(on),
    warm: { isWarm: true },
    register: { fails: 0, tries: 0 },
  }
  mock.store(on, stored)
  mock.env(on, env)
  // The first `register.fails` registrations throw, as before the prompt is up.
  on('command.register', () => {
    if (calls.register.tries++ < calls.register.fails)
      throw new Error('no session is bound in this process (the REPL has not mounted)')
    return { value: { command: 'taskpane' } }
  })
  // Panes open and close as a session's would; ui.panes lists the open ones.
  const panes = (openPanes = new Set<string>())
  on('ui.open', (_, e) => {
    panes.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    panes.delete(e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: [...panes].map(id => ({ id, title: 'Tasks', isShown: true, isFocused: false, isPlaced: true })),
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'test-session' }))
  on('tool.call', () => ({ result: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 90_000, window: 1_000_000, percent: 9 },
      rateLimits: [],
      cost: { usd: 1.5 },
      promptCache: { isWarm: calls.warm.isWarm, ttl: '5m' as const, expiresAt: calls.clock.now() + 120_000 },
    },
  }))
  const isFresh = isFreshSession
  on('session.messages', () => ({ value: (isFresh ? [] : MESSAGES) as never }))
  on('model.fork', (_, e) => {
    calls.fork.push(e.prompt)
    return { value: { isAnswered: true, text: fork.shift() ?? NOTHING, usage, model: 'claude-opus-5-5' } }
  })
  on('model.complete', (_, e) => {
    calls.haiku.push(e.prompt)
    calls.models.push(e.model)
    return { value: { isAnswered: true, text: haiku.shift() ?? NOTHING, usage, model: 'claude-haiku-5-5' } }
  })
  return calls
}

const PANE = {
  plugin: 'task-pane',
  component: 'Pane',
  requestId: 'task-pane',
  surface: 'vscode',
  props: {
    title: 'Tasks',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'taskpane',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

/** A manual sync (a plan forming), then four tool calls a minute later (progress). */
async function work($: Engine, calls: Calls, mode: string) {
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  const said = await command($, `mode ${mode}`)
  expect(said.text).toBe(`Task tracker mode: ${mode}.`)
  await command($, 'cost on')
  await command($, 'sync')
  // Syncs run in the background: let them finish.
  await calls.clock.settle()
  await calls.clock.advance(60_000)
  for (let i = 0; i < 4; i++) await $.tool.call({ tool: 'Bash', command: 'ls' })
  await calls.clock.settle()
}

async function texts($: Engine) {
  const ui = await $.ui.mount(PANE)
  const all = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  await ui.unmount()
  return all.join('\n')
}

test('main: every sync asks the session model over the cached conversation', async ($, on) => {
  const calls = engine(on, [PLAN, NOTHING], [])
  await work($, calls, 'main')

  expect(calls.fork.length).toBe(2)
  expect(calls.haiku.length).toBe(0)
  expect(calls.fork[0]).toContain('A side question from the task-pane mod')
  const shown = await texts($)
  expect(shown).toContain('Add theme toggle')
  expect(shown).toContain('Wire CSS variables')
  expect(shown).toContain('main 2×')
})

test('haiku: every sync asks Haiku over a digest, never the session model', async ($, on) => {
  const calls = engine(on, [], [PLAN, NOTHING])
  await work($, calls, 'haiku')

  expect(calls.fork.length).toBe(0)
  expect(calls.haiku.length).toBe(2)
  expect(calls.haiku[0]).toContain('Agent ran Bash: {"command":"rg theme src"}')
  expect(calls.haiku[0]).toContain('"you" means the agent')
  const shown = await texts($)
  expect(shown).toContain('Add theme toggle')
  expect(shown).toContain('haiku 2×')
})

test('mix: Haiku for the plan and progress, the session model once at the turn end', async ($, on) => {
  const calls = engine(on, [NOTHING], [PLAN, NOTHING])
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await command($, 'mode mix')
  await $.prompt.submit({ text: 'add a theme toggle', wait: false, origin: { kind: 'composer' } } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await calls.clock.settle()
  expect(calls.haiku.length).toBe(1)
  expect(calls.fork.length).toBe(0)

  await calls.clock.advance(60_000)
  for (let i = 0; i < 4; i++) await $.tool.call({ tool: 'Bash', command: 'ls' })
  await calls.clock.settle()
  expect(calls.haiku.length).toBe(2)
  expect(calls.fork.length).toBe(0)

  await $.turn.complete({
    answer: 'Done.',
    durationMs: 1,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
    text: 'Done.',
  } as never)
  await calls.clock.settle()
  expect(calls.fork.length).toBe(1)
  // The session model corrects the list Haiku built.
  expect(calls.fork[0]).toContain('Add theme toggle')
  const shown = await texts($)
  expect(shown).toContain('tracking: mix')
})

test('haiku is the default, and TASK_PANE_MODEL picks another small model', async ($, on) => {
  const calls = engine(on, [], [PLAN], { TASK_PANE_MODEL: 'claude-haiku-6' })
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()
  expect(calls.fork.length).toBe(0)
  expect(calls.models).toEqual(['claude-haiku-6'])
  expect((await command($, 'mode')).text).toContain('haiku')
})

test('mix: an unreadable Haiku answer falls back to the session model', async ($, on) => {
  const calls = engine(on, [PLAN, PLAN], ['sorry, no JSON today'])
  await work($, calls, 'mix')

  expect(calls.haiku.length).toBe(1)
  expect(calls.fork.length).toBe(2)
  expect(await texts($)).not.toContain('unreadable')
})

test('the digest keeps what was said, the tools run and their results, newest last', () => {
  const d = digest(MESSAGES)
  expect(d).toBe(
    [
      'User: Add dark mode to the settings page',
      'Agent: Plan: add a theme toggle, then wire it to CSS variables.',
      'Agent ran Bash: {"command":"rg theme src"}',
      '  result: src/theme.ts',
    ].join('\n'),
  )
  expect(digest(MESSAGES, 40).startsWith('…\n')).toBe(true)
})

test('a cold cache: main skips the sync, mix asks Haiku, a manual sync still asks main', async ($, on) => {
  const calls = engine(on, [PLAN, PLAN], [PLAN])
  calls.warm.isWarm = false
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await command($, 'mode main')
  await calls.clock.advance(60_000)
  for (let i = 0; i < 4; i++) await $.tool.call({ tool: 'Bash', command: 'ls' })
  await calls.clock.settle()
  expect(calls.fork.length).toBe(0)
  expect(await texts($)).toContain('No tasks')

  await command($, 'mode mix')
  await calls.clock.advance(60_000)
  for (let i = 0; i < 4; i++) await $.tool.call({ tool: 'Bash', command: 'ls' })
  await calls.clock.settle()
  expect(calls.fork.length).toBe(0)
  expect(calls.haiku.length).toBe(1)

  await command($, 'sync')
  await calls.clock.settle()
  expect(calls.fork.length).toBe(1)
})

test('cost and cache lines are off by default, and each turns on by itself and stays on', async ($, on) => {
  const calls = engine(on, [PLAN], [])
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await command($, 'mode main')
  expect(await texts($)).not.toContain('tracker ≈')
  expect((await command($, 'cost')).text).toContain('Showing the tracker cost')
  expect(await texts($)).not.toContain('cache warm')
  await command($, 'cache on')
  await command($, 'sync')
  await calls.clock.settle()
  const shown = await texts($)
  expect(shown).toContain('ctx 90k/1000k 9%')
  expect(shown).toContain('cache warm 120s left (5m)')
  // 100 in, 9,000 cached, 50 out on Opus 5.5: $0.0004 + $0.0018 + $0.001.
  expect(shown).toContain('main 1× ≈$0.0032 · tracker ≈$0.0032 = 0% of session ≈$1.50')
  await command($, 'cost off')
  expect(await texts($)).not.toContain('tracker ≈')
})

test('a cost line turned on in an earlier session shows from the start', async ($, on) => {
  engine(on, [], [], {}, { showCost: true })
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  const shown = await texts($)
  expect(shown).toContain('tracker ≈$0')
  expect(shown).not.toContain('cache warm')
})

test('a blind comparison keeps three lists, and a vote reveals which was which', async ($, on) => {
  const calls = engine(on, [PLAN, PLAN], [PLAN])
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  const started = await command($, 'compare')
  expect(started.text).toContain('Blind comparison on')
  await command($, 'sync')
  await calls.clock.settle()
  // A manual sync: main and mix ask the session model, haiku asks Haiku.
  expect(calls.fork.length).toBe(2)
  expect(calls.haiku.length).toBe(1)

  let shown = await texts($)
  expect(shown).toContain('List A')
  expect(shown).not.toContain('haiku 1×')
  expect(shown.split('Add theme toggle').length - 1).toBe(3)

  const voted = await command($, 'vote B')
  expect(voted.text).toMatch(/A was (main|haiku|mix), B was (main|haiku|mix), C was (main|haiku|mix)/)
  shown = await texts($)
  expect(shown).toMatch(/B · (main|haiku|mix) · 1×/)

  const ended = await command($, 'compare off')
  expect(ended.text).toContain('Comparison ended')
})

test('cost estimates follow list prices, and the report sums comparisons by strategy', () => {
  const u = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 0,
  }
  expect(Math.round((estimateUsd('claude-opus-5-5', u) ?? 0) * 100)).toBe(2420)
  expect(Math.round((estimateUsd('claude-haiku-5-5', u) ?? 0) * 100)).toBe(61)
  expect(estimateUsd('some-future-model', u)).toBeNull()

  const c = startCompare([], 0, () => 0.5)
  c.spend.haiku = { ...c.spend.haiku, runs: 4, usd: 0.004, ms: 4000 }
  c.votes.push({ at: 1, pick: 'haiku' })
  const text = report([c])
  expect(text).toContain('| haiku | 1 | 4 | $0.0040 | $0.0010 | 1.0s | 0 | 0 |')
  expect(text).toContain('| main | 0 | 0 |')
})

test('where focus is unknown, what was added since your last message is new', async ($, on) => {
  const calls = engine(on, [], [PLAN])
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()
  expect(await texts($)).toContain('2 new')
  await $.prompt.submit({ text: 'thanks', wait: false, origin: { kind: 'composer' } } as never)
  await calls.clock.settle()
  expect(await texts($)).not.toContain(' new')
})

test('on the terminal, the list scrolls to show tasks the tracker adds', async ($, on) => {
  const many = JSON.stringify({
    add: Array.from({ length: 14 }, (_, i) => ({ ref: `r${i}`, text: `Step ${i + 1}` })),
    status: {},
    remove: [],
  })
  const more = JSON.stringify({ add: [{ ref: 'z', text: 'Ship the release' }], status: {}, remove: [] })
  const calls = engine(on, [], [many, more])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.resize({ columns: 60, rows: 6, in: 'list' })
  // What the list draws, as text: the rows it shows in its 6 lines.
  const visible = async () => JSON.stringify(await ui.drawn({ in: 'list' }))
  expect(await visible()).toContain('Step 1"')
  expect(await visible()).not.toContain('Step 14')

  await command($, 'sync')
  await calls.clock.settle()
  const shown = await visible()
  expect(shown).toContain('Ship the release')
  expect(shown).not.toContain('Step 1"')
  await ui.unmount()
})

test('pane keys: option+arrow reorders, C twice clears, u undoes', async ($, on) => {
  const three = JSON.stringify({
    add: [
      { ref: 'a', text: 'First' },
      { ref: 'b', text: 'Second' },
      { ref: 'c', text: 'Third' },
    ],
    status: {},
    remove: [],
  })
  const calls = engine(on, [], [three])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const order = async () => JSON.stringify(await ui.drawn({ in: 'list' })).match(/First|Second|Third/g) ?? []

  // The cursor starts on the newest batch's first task: First. Option+down moves it.
  await ui.key({ key: 'down', meta: true, in: 'list' })
  await calls.clock.settle()
  expect(await order()).toEqual(['Second', 'First', 'Third'])

  // C asks first; another key keeps the list; C twice clears; u brings it back.
  await ui.key({ key: 'C', in: 'list' })
  await ui.key({ key: 'x', in: 'list' })
  expect(await order()).toHaveLength(3)
  await ui.key({ key: 'C', in: 'list' })
  await ui.key({ key: 'C', in: 'list' })
  await calls.clock.settle()
  expect(await order()).toHaveLength(0)
  await ui.key({ key: 'u', in: 'list' })
  await calls.clock.settle()
  expect(await order()).toEqual(['Second', 'First', 'Third'])
  await ui.unmount()
})

test('do next, hide done, copy and the focus badge with Windows key names', async ($, on) => {
  const three = JSON.stringify({
    add: [
      { ref: 'a', text: 'First' },
      { ref: 'b', text: 'Second' },
      { ref: 'c', text: 'Third' },
    ],
    status: {},
    remove: [],
  })
  const calls = engine(on, [], [three])
  const appended: string[] = []
  const copied: string[] = []
  on('session.append', (_, e, next) => {
    for (const b of e.message.content) if (b.type === 'text') appended.push(String(b.text))
    return next(e)
  })
  on('session.info', () => ({ value: { platform: 'windows', transcriptPath: '/t.jsonl' } }))
  on('ui.copy', (_, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const list = async () => JSON.stringify(await ui.drawn({ in: 'list' })).match(/First|Second|Third/g) ?? []

  // Check off First, then n on Third: it goes first among the open tasks
  // and the agent is told at once.
  await ui.key({ key: 'space', in: 'list' })
  await calls.clock.settle()
  await ui.key({ key: 'G', shift: true, in: 'list' })
  await ui.key({ key: 'n', in: 'list' })
  await calls.clock.settle()
  expect(await list()).toEqual(['First', 'Third', 'Second'])
  expect(appended.at(-1)).toContain('switch to it now')

  // h hides finished tasks; c copies the whole list as Markdown.
  await ui.key({ key: 'h', in: 'list' })
  await calls.clock.settle()
  expect(await list()).toEqual(['Third', 'Second'])
  await ui.key({ key: 'c', in: 'list' })
  expect(copied.at(-1)).toBe('- [x] First\n- [ ] Third\n- [ ] Second')
  await ui.unmount()

  // Unfocused: a quiet badge and how to get in. Focused: a lit badge and
  // the keys, spelled for a Windows keyboard.
  const quiet = JSON.stringify(await $.ui.render({ ...PANE, surface: 'terminal' }))
  expect(quiet).toContain('ctrl+x t')
  expect(quiet).not.toContain('TASKS')
  const lit = JSON.stringify(
    await $.ui.render({ ...PANE, surface: 'terminal', props: { ...PANE.props, isFocused: true } }),
  )
  expect(lit).toContain('TASKS')
  expect(lit).toContain('alt+↑↓')
  expect(lit).not.toContain('⌥')
})

test('rebinding a key in /taskpane keys works in the pane and is kept', async ($, on) => {
  const three = JSON.stringify({
    add: [
      { ref: 'a', text: 'First' },
      { ref: 'b', text: 'Second' },
      { ref: 'c', text: 'Third' },
    ],
    status: {},
    remove: [],
  })
  const calls = engine(on, [], [three])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await command($, 'sync')
  await calls.clock.settle()

  const set = await command($, 'keys reorder-down ctrl+down')
  expect(set.text).toContain('reorder-down is now')
  expect((await command($, 'keys next escape')).text).toContain('Not set')
  expect((await command($, 'keys bogus x')).text).toContain('No action')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const order = async () => JSON.stringify(await ui.drawn({ in: 'list' })).match(/First|Second|Third/g) ?? []
  // The old default does nothing now; the new key moves the task.
  await ui.key({ key: 'down', meta: true, in: 'list' })
  await calls.clock.settle()
  expect(await order()).toEqual(['First', 'Second', 'Third'])
  await ui.key({ key: 'down', ctrl: true, in: 'list' })
  await calls.clock.settle()
  expect(await order()).toEqual(['Second', 'First', 'Third'])
  await ui.unmount()

  expect((await command($, 'keys')).text).toContain('(yours)')
  await command($, 'keys reset')
  expect((await command($, 'keys')).text).not.toContain('(yours)')
})

test('keys stored in an earlier session are in force', async ($, on) => {
  engine(on, [], [], {}, { keys: { next: ['N'] } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const listed = (await command($, 'keys')).text
  expect(listed).toMatch(/next\s+N\s.*\(yours\)/)
})

test('/taskpane alone toggles the pane; show and hide are explicit', async ($, on) => {
  engine(on, [], [])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await command($, '')).text).toContain('shown')
  expect(openPanes.has('task-pane')).toBe(true)
  expect((await command($, '')).text).toContain('hidden')
  expect(openPanes.has('task-pane')).toBe(false)
  await command($, 'show')
  await command($, 'show')
  expect(openPanes.has('task-pane')).toBe(true)
  await command($, 'hide')
  expect(openPanes.has('task-pane')).toBe(false)
})

test('a reload before the prompt is up still ends with /taskpane registered', async ($, on) => {
  const calls = engine(on, [], [])
  calls.register.fails = 1
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The rest of start-up still ran: the stored settings are in force.
  expect((await command($, 'keys')).text).toContain('Task pane keys')
  await calls.clock.advance(1000)
  await calls.clock.settle()
  expect(calls.register.tries).toBe(2)
})

function memFs(on: On, files: Record<string, string>) {
  const under = (dir: string) => [
    ...new Set(
      Object.keys(files)
        .filter(f => f.startsWith(`${dir}/`))
        .map(f => f.slice(dir.length + 1).split('/')[0]!),
    ),
  ]
  on('fs.read', (_, e) => {
    if (!(e.path in files)) throw new Error('ENOENT')
    return { value: files[e.path]! }
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    files[e.to] = files[e.from]!
    delete files[e.from]
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: e.path in files || under(e.path).length > 0 }))
  on('fs.list', (_, e) => ({ value: under(e.path).map(name => ({ name })) as never }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.toast', () => ({ value: undefined }))
}

test('without TASK_PANE_CARRY_HOURS a new session leaves other lists alone; /taskpane take takes the newest, of any age', async ($, on) => {
  isFreshSession = true
  const calls = engine(on, [], ['- Half done'], { TASK_PANE_HOME: '/tp' })
  isFreshSession = false
  const list = [{ id: 'a', text: 'Fix the parser', status: 'pending', parent: null, by: 'agent' }]
  const files: Record<string, string> = {
    '/tp/sessions/pi/p1.json': JSON.stringify({
      harness: 'pi',
      session: 'p1',
      cwd: '/work',
      updatedAt: Date.now() - 3 * 86_400_000,
      tasks: list,
    }),
  }
  memFs(on, files)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await calls.clock.settle()
  expect(JSON.parse(files['/tp/sessions/pi/p1.json']!).handedTo).toBeUndefined()
  expect((await command($, 'take codex')).text).toBe('No unfinished Codex task list in this folder to take over.')
  expect((await command($, 'take pi')).text).toBe(
    "Took over pi's list (1 task). The agent will see it at its next step.",
  )
  expect(JSON.parse(files['/tp/sessions/pi/p1.json']!).handedTo.harness).toBe('claude-code')
  // The note waits for the summary, then goes.
  await calls.clock.settle()
  await calls.clock.advance(15_000)
  expect(calls.haiku.at(-1)).toContain('Fix the parser')
})

test("a new session takes over the folder's unfinished Codex list, marks it handed on, and tells the agent with a summary", async ($, on) => {
  isFreshSession = true
  const calls = engine(on, [], ['- The parser is half done; tests not written'], {
    TASK_PANE_HOME: '/tp',
    TASK_PANE_CARRY_HOURS: '6',
  })
  isFreshSession = false
  const codexList = [
    { id: 'a', text: 'Write the parser', status: 'active', parent: null, by: 'agent' },
    { id: 'b', text: 'Write tests', status: 'pending', parent: null, by: 'agent' },
  ]
  const files: Record<string, string> = {
    '/tp/sessions/codex/cx.json': JSON.stringify({
      v: 1,
      harness: 'codex',
      session: 'cx',
      cwd: '/work',
      updatedAt: Date.now() - 60_000,
      tasks: codexList,
      pending: [],
    }),
    '/tp/sessions/codex/old.json': JSON.stringify({
      v: 1,
      harness: 'codex',
      session: 'old',
      cwd: '/elsewhere',
      updatedAt: Date.now(),
      tasks: codexList,
    }),
  }
  const under = (dir: string) => [
    ...new Set(
      Object.keys(files)
        .filter(f => f.startsWith(`${dir}/`))
        .map(f => f.slice(dir.length + 1).split('/')[0]!),
    ),
  ]
  on('fs.read', (_, e) => {
    if (!(e.path in files)) throw new Error('ENOENT')
    return { value: files[e.path]! }
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    files[e.to] = files[e.from]!
    delete files[e.from]
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: e.path in files || under(e.path).length > 0 }))
  on('fs.list', (_, e) => ({ value: under(e.path).map(name => ({ name })) as never }))
  on('session.cwd', () => ({ value: '/work' }))
  on('ui.toast', () => ({ value: undefined }))
  const appended: string[] = []
  on('session.append', (_, e, next) => {
    for (const b of e.message.content) if (b.type === 'text') appended.push(String(b.text))
    return next(e)
  })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await calls.clock.settle()

  expect(JSON.parse(files['/tp/sessions/codex/cx.json']!).handedTo.harness).toBe('claude-code')
  expect(JSON.parse(files['/tp/sessions/codex/old.json']!).handedTo).toBeUndefined()
  expect(calls.haiku[0]).toContain('Write the parser')
  const mine = JSON.parse(files['/tp/sessions/claude-code/test-session.json']!)
  expect(mine.tasks.map((t: { text: string }) => t.text)).toEqual(['Write the parser', 'Write tests'])
  expect(appended.length).toBe(1)
  expect(appended[0]).toContain('from another coding agent (Codex)')
  expect(appended[0]).toContain('Progress so far:\n- The parser is half done')
  expect(appended[0]).toContain('- Write the parser (was in progress)')
})

test("/taskpane give puts this list in another agent's session; H opens a picker of this folder's lists", async ($, on) => {
  const calls = engine(on, [], ['- Done: nothing yet'], { TASK_PANE_HOME: '/tp' })
  const files: Record<string, string> = {
    '/tp/sessions/codex/cx.json': JSON.stringify({
      harness: 'codex',
      session: 'cx',
      cwd: '/work',
      title: 'Release prep',
      updatedAt: Date.now() - 60_000,
      tasks: [],
      pending: [],
    }),
  }
  memFs(on, files)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await calls.clock.settle()
  expect((await command($, 'give codex')).text).toBe('Nothing open on this list to give.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, isFocused: true } })
  await ui.post({ op: 'add', text: 'Ship it', after: null, asChild: false }, { in: 'list' })
  expect((await command($, 'give opencode')).text).toBe(
    'No OpenCode session in this folder yet. Start it here first, then give the list (or take it from there).',
  )
  // H with work on the list: a picker of agents to give it to; a number picks.
  await ui.key({ key: 'H', shift: true, in: 'list' })
  await calls.clock.settle()
  expect((await ui.find({ type: 'Text', text: /Give this list to/, in: 'list' }))?.text).toContain('press its number')
  expect((await ui.find({ type: 'Text', text: /Release prep/, in: 'list' }))?.text).toContain('Codex "Release prep"')
  await ui.key({ key: '1', in: 'list' })
  await calls.clock.settle()
  const theirs = JSON.parse(files['/tp/sessions/codex/cx.json']!)
  expect(theirs.tasks.map((t: { text: string }) => t.text)).toEqual(['Ship it'])
  expect(theirs.handoff).toEqual({ from: 'claude-code', fromSession: 'test-session', summary: '- Done: nothing yet' })
  expect(theirs.pending).toEqual(['handed this work over from another agent'])
  expect(await ui.find({ type: 'Text', text: /Give this list to/, in: 'list' })).toBeUndefined()
  await ui.unmount()
})
