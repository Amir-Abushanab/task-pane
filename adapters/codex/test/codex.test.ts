// Taking a list over at session start is opt-in: these tests turn it on.
process.env.TASK_PANE_CARRY_HOURS = '6'
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { edit, type Ask } from '@task-pane/core'
import { load, readEvents, update } from '@task-pane/core/node'
import { codexArgs, parseExecJson } from '../src/ask.ts'
import { HOOK_EVENTS, pluginFiles, writePlugin } from '../src/cli.ts'
import { handle, type HookPayload } from '../src/handle.ts'
import { planSteps, planToSync } from '../src/plan.ts'
import { codexState, withCodex } from '../src/state.ts'
import type { TOOL } from '../src/statusline.ts'
import { render, respond, URI } from '../src/statusline.ts'
import { gatherEvents, runTracker } from '../src/tracker.ts'
import { mergeEvents, transcriptMessages } from '../src/transcript.ts'

const SRC = path.join(import.meta.dirname, '..', 'src')
let dir = ''
let started: string[] = []
let clock = 1_000_000
const deps = { now: () => clock, startTracker: (s: string) => void started.push(s) }
const S = 'thread-1'
const base = { session_id: S, turn_id: 'turn-1', cwd: '/work/app', transcript_path: null }
const hook = (p: Partial<HookPayload> & { hook_event_name: string }) => handle({ ...base, ...p } as HookPayload, deps)
const add = (text: string) =>
  update('codex', S, s => edit(s, { op: 'add', text, after: s.tasks.at(-1)?.id ?? null, asChild: false }))

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-codex-'))
  process.env.TASK_PANE_HOME = dir
  started = []
  clock = 1_000_000
})
afterEach(() => {
  delete process.env.TASK_PANE_HOME
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a prompt starts the turn, names the session and hands over queued edits once', () => {
  add('Write the migration')
  const out = hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Add a --priority flag\nand tests' })
  assert.ok(out && 'hookSpecificOutput' in out)
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(out.hookSpecificOutput.additionalContext, /Write the migration/)
  const s = load('codex', S)
  assert.equal(s.title, 'Add a --priority flag')
  assert.equal(s.cwd, '/work/app')
  assert.equal(s.isWorking, true)
  assert.deepEqual(s.pending, [])
  assert.equal(codexState(s).turnId, 'turn-1')
  assert.deepEqual(
    readEvents('codex', S).map(e => e.kind),
    ['user'],
  )
  assert.equal(hook({ hook_event_name: 'UserPromptSubmit', prompt: 'again' }), null, 'nothing left to hand over')
})

test('tool calls log, start one tracker on the first call, and deliver a note at the next call', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  assert.equal(
    hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'a\nb' }),
    null,
  )
  assert.deepEqual(started, [S])
  assert.ok(load('codex', S).tracker.runningSince)
  clock += 1000
  add('Also update the docs')
  const out = hook({
    hook_event_name: 'PostToolUse',
    tool_name: 'apply_patch',
    tool_input: 'x'.repeat(5000),
    tool_response: { exit_code: 1 },
  })
  assert.ok(out && 'hookSpecificOutput' in out)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(out.hookSpecificOutput.additionalContext, /Also update the docs/)
  assert.deepEqual(started, [S], 'not due again yet')
  const ev = readEvents('codex', S)
  const last = ev.at(-1)
  assert.equal(last?.kind, 'tool')
  assert.ok(last?.kind === 'tool' && typeof last.input === 'string' && last.input.length <= 1001)
  assert.ok(last?.kind === 'tool' && last.isError === true)
})

test('a due run while the tracker is busy asks for a rerun instead of a second process', () => {
  update('codex', S, s => ({ ...s, tracker: { ...s.tracker, runningSince: clock } }))
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash' })
  assert.deepEqual(started, [])
  assert.equal(codexState(load('codex', S)).isRerunWanted, true)
  // A claim older than the stale limit is taken over.
  clock += 10 * 60_000
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go', turn_id: 'turn-2' })
  hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', turn_id: 'turn-2' })
  assert.deepEqual(started, [S])
})

test('Stop holds the agent back once with pending edits, then ends the turn and runs the tracker', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash' })
  update('codex', S, s => ({ ...s, tracker: { ...s.tracker, runningSince: null } }))
  started = []
  add('Run the linter too')
  const out = hook({ hook_event_name: 'Stop', last_assistant_message: 'Done.', stop_hook_active: false })
  assert.ok(out && 'decision' in out)
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Run the linter too/)
  assert.deepEqual(started, [], 'the turn goes on: no turn-end run yet')
  assert.equal(load('codex', S).isWorking, true)
  // More edits during the continuation do not block a second time in the same turn.
  add('And the formatter')
  assert.equal(hook({ hook_event_name: 'Stop', last_assistant_message: 'Linted.', stop_hook_active: true }), null)
  assert.deepEqual(started, [S])
  const s = load('codex', S)
  assert.equal(s.isWorking, false)
  assert.equal(codexState(s).finalReply, 'Linted.')
  assert.equal(s.pending.length, 1, 'left for the next prompt')
})

test('Stop never blocks twice for one turn even without stop_hook_active', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  add('One')
  assert.ok(hook({ hook_event_name: 'Stop', last_assistant_message: 'a' }))
  add('Two')
  assert.equal(hook({ hook_event_name: 'Stop', last_assistant_message: 'b' }), null)
})

test('a chat-only turn does not run the tracker', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'what is 2+2' })
  assert.equal(hook({ hook_event_name: 'Stop', last_assistant_message: '4' }), null)
  assert.deepEqual(started, [])
})

test('subagent hooks are logged but get no notes and never block', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  add('Pending edit')
  assert.equal(hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'sub-1' }), null)
  assert.equal(hook({ hook_event_name: 'Stop', agent_id: 'sub-1', last_assistant_message: 'x' }), null)
  assert.equal(load('codex', S).pending.length, 1)
})

test('update_plan steps go on the list without a model call', () => {
  add('Add the flag')
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  const plan = {
    plan: [
      { step: 'Add the flag', status: 'completed' },
      { step: 'Write tests', status: 'in_progress' },
      { step: 'Update README', status: 'pending' },
    ],
  }
  hook({ hook_event_name: 'PostToolUse', tool_name: 'update_plan', tool_input: JSON.stringify(plan) })
  const ts = load('codex', S).tasks
  assert.deepEqual(
    ts.map(t => [t.text, t.status]),
    [
      ['Add the flag', 'done'],
      ['Write tests', 'active'],
      ['Update README', 'pending'],
    ],
  )
  assert.equal(planSteps('not json'), null)
  assert.deepEqual(planToSync([], []), { add: [], status: {}, remove: [] })
})

const answer = (o: unknown) => JSON.stringify(o)

test('the tracker merges its answer, records usage and clears its claim', async () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Add a --priority flag' })
  hook({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: '*** Update File: todo.js' })
  let prompt = ''
  const ask: Ask = async p => {
    prompt = p
    return {
      text: answer({ add: [{ ref: 'n1', text: 'Add --priority flag', status: 'active' }], status: {}, remove: [] }),
      inTokens: 100,
      outTokens: 9,
      model: 'fake',
    }
  }
  await runTracker(S, { ask })
  assert.match(prompt, /User: Add a --priority flag/)
  assert.match(prompt, /Agent ran apply_patch/)
  const s = load('codex', S)
  assert.equal(s.tasks[0]?.text, 'Add --priority flag')
  assert.equal(s.tasks[0]?.isNew, true)
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tracker.inTokens, 100)
  assert.equal(s.tracker.runningSince, null)
})

test('an edit made while the tracker waits on the model is kept, and a wanted rerun happens', async () => {
  add('Mine')
  let calls = 0
  const ask: Ask = async () => {
    calls++
    if (calls === 1) {
      add('Added during the call')
      update('codex', S, s => withCodex(s, { isRerunWanted: true, finalReply: 'All done.' }))
    }
    return { text: answer({ add: [{ text: `From run ${calls}` }], status: {}, remove: [] }) }
  }
  await runTracker(S, { ask })
  const s = load('codex', S)
  assert.equal(calls, 2)
  assert.deepEqual(
    s.tasks.map(t => t.text),
    ['Mine', 'Added during the call', 'From run 1', 'From run 2'],
  )
  assert.equal(s.tracker.runningSince, null)
  assert.equal(codexState(s).isRerunWanted, false)
  assert.equal(codexState(s).finalReply, null)
})

test('a failing model call is recorded, not thrown', async () => {
  update('codex', S, s => ({ ...s, tracker: { ...s.tracker, runningSince: 5 } }))
  await runTracker(S, { ask: async () => Promise.reject(new Error('rate limited')) })
  const s = load('codex', S)
  assert.equal(s.tracker.lastError, 'rate limited')
  assert.equal(s.tracker.runningSince, null)
})

test('the transcript adds the agent commentary between tool calls, by time', () => {
  const t0 = Date.parse('2026-12-15T10:00:00.000Z')
  const file = path.join(dir, 'rollout.jsonl')
  const line = (ms: number, role: string, text: string) =>
    JSON.stringify({
      timestamp: new Date(ms).toISOString(),
      type: 'response_item',
      payload: { type: 'message', role, content: [{ type: 'output_text', text }] },
    })
  fs.writeFileSync(
    file,
    [
      line(t0 - 60_000, 'assistant', 'old, before the log window'),
      line(t0 + 500, 'assistant', 'I will add the flag first.'),
      line(t0 + 1500, 'user', 'not the agent'),
      '{broken',
      line(t0 + 2500, 'assistant', 'Done.'),
    ].join('\n'),
  )
  const said = transcriptMessages(file, t0)
  assert.deepEqual(
    said.map(e => e.kind === 'agent' && e.text),
    ['I will add the flag first.', 'Done.'],
  )
  const merged = mergeEvents(
    [
      { kind: 'user', text: 'add a flag', at: t0 },
      { kind: 'tool', name: 'apply_patch', at: t0 + 1000 },
      { kind: 'agent', text: 'Done.', at: t0 + 3000 },
    ],
    said,
  )
  assert.deepEqual(
    merged.map(e => (e.kind === 'tool' ? e.name : e.text)),
    ['add a flag', 'I will add the flag first.', 'apply_patch', 'Done.'],
  )
  assert.equal(transcriptMessages(path.join(dir, 'missing.jsonl')).length, 0)
})

test('the final reply is not repeated in the digest', () => {
  hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go' })
  hook({ hook_event_name: 'Stop', last_assistant_message: 'All set.' })
  const ev = gatherEvents(S, null, 'All set.')
  assert.deepEqual(
    ev.map(e => e.kind),
    ['user'],
  )
})

test('the status line shows completed, active, and pending tasks in order', () => {
  add('One')
  add('Two')
  add('Three')
  add('Four')
  add('Five')
  add('Six')
  update('codex', S, s => ({
    ...s,
    pending: [],
    tasks: s.tasks.map((t, i) => ({
      ...t,
      status: i === 0 ? 'done' : i === 1 ? 'active' : 'pending',
      parent: i === 1 ? s.tasks[0]!.id : t.parent,
      isCollapsed: i === 0,
    })),
  }))
  assert.equal(render(null), null)

  const tools = respond('tools/list', {}) as { tools: (typeof TOOL)[] }
  assert.equal(tools.tools[0]?._meta['openai/ui'].entrypoints[0]?.type, 'statusline')
  const read = respond('resources/read', {
    uri: URI,
    _meta: { 'com.openai/codex-statusline-state': { thread: { id: S } } },
  }) as {
    contents: { text: string; mimeType: string }[]
  }
  assert.equal(read.contents[0]?.mimeType, 'application/json')
  assert.match(read.contents[0]?.text ?? '', /Tasks 1\/6/)
  assert.match(read.contents[0]?.text ?? '', /✔ One · ↳ ▶ Two · ○ Three · ○ Four · ○ Five · ○ Six/)

  update('codex', S, s => ({ ...s, tasks: s.tasks.map(t => ({ ...t, status: 'done' })) }))
  const complete = JSON.stringify(render(load('codex', S)))
  assert.match(complete, /Tasks 6\/6/)
  assert.match(complete, /✔ One · ↳ ✔ Two · ✔ Three · ✔ Four · ✔ Five · ✔ Six/)

  const none = respond('resources/read', {
    uri: URI,
    _meta: { 'com.openai/codex-statusline-state': { thread: { id: 'nope' } } },
  }) as {
    contents: { text: string }[]
  }
  assert.equal(none.contents[0]?.text, 'null')
  assert.throws(() => respond('nope', {}))
})

test('the status line keeps large checklists within the Codex text limit', () => {
  add('First task')
  const session = load('codex', S)
  const task = session.tasks[0]!
  const tasks = Array.from({ length: 200 }, (_, i) => ({
    ...task,
    id: String(i),
    text: `Task ${i} ${'測'.repeat(110)}`,
  }))
  const tree = render({ ...session, tasks })
  assert.ok(tree && typeof tree !== 'string')
  const checklist = tree.children?.at(-1)
  assert.ok(typeof checklist === 'string')
  assert.match(checklist, /^ · ○ Task 0 /)
  assert.match(checklist, /… \d+ more$/)
  assert.ok(Buffer.byteLength('Tasks 0/200') + Buffer.byteLength(checklist) <= 16 * 1024)
})

test('the status line MCP server answers over stdio', () => {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'bogus' },
  ]
    .map(x => JSON.stringify(x))
    .join('\n')
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(SRC, 'statusline.ts')], {
    input,
    encoding: 'utf8',
    env: { ...process.env },
  })
  const lines = r.stdout
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as { id: number; result?: unknown; error?: { code: number } })
  assert.deepEqual(
    lines.map(l => l.id),
    [1, 2, 3],
  )
  assert.equal(lines[2]?.error?.code, -32601)
})

test('codex exec output yields the final message and token use', () => {
  const out = [
    '{"type":"thread.started","thread_id":"x"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"{\\"add\\":[]}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":12950,"cached_input_tokens":9472,"output_tokens":9}}',
  ].join('\n')
  assert.deepEqual(parseExecJson(out), { text: '{"add":[]}', inTokens: 12950, outTokens: 9 })
  assert.equal(parseExecJson('nothing'), null)
  const args = codexArgs('gpt-6-luna', 'low', '/tmp/x', ['--disable', 'hooks'])
  for (const a of ['--ephemeral', '--skip-git-repo-check', '--json', 'read-only']) assert.ok(args.includes(a), a)
  assert.equal(args.at(-1), '-')
})

test('the plugin files point at this checkout with absolute paths', () => {
  const files = pluginFiles({ node: '/opt/node', src: '/repo/adapters/codex/src', version: '9.9.9' })
  const hooks = files['plugins/task-pane/hooks.json'] as { hooks: Record<string, { hooks: { command: string }[] }[]> }
  assert.deepEqual(Object.keys(hooks.hooks), [...HOOK_EVENTS])
  assert.equal(hooks.hooks.Stop?.[0]?.hooks[0]?.command, `'/opt/node' --no-warnings '/repo/adapters/codex/src/hook.ts'`)
  const manifest = files['plugins/task-pane/.codex-plugin/plugin.json'] as {
    hooks: string
    mcpServers: string
    version: string
  }
  assert.equal(manifest.hooks, './hooks.json')
  assert.equal(manifest.version, '9.9.9')
  writePlugin(path.join(dir, 'mp'), files)
  assert.ok(fs.existsSync(path.join(dir, 'mp', '.agents/plugins/marketplace.json')))
})

// End to end: the real hook command, a real detached tracker, a fake model.
test('the hook command answers fast and its detached tracker fills in the list', async () => {
  const fake = path.join(dir, 'fake-ask.sh')
  fs.writeFileSync(
    fake,
    `#!/bin/sh\ncat > /dev/null\necho '{"add":[{"text":"Add the --priority flag","status":"active"}],"status":{},"remove":[]}'\n`,
  )
  fs.chmodSync(fake, 0o755)
  const env = { ...process.env, TASK_PANE_HOME: dir, TASK_PANE_ASK_CMD: fake }
  const run = (p: object, extra: NodeJS.ProcessEnv = {}) => {
    const t = Date.now()
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(SRC, 'hook.ts')], {
      input: JSON.stringify({ ...base, ...p }),
      encoding: 'utf8',
      env: { ...env, ...extra },
    })
    return { ...r, ms: Date.now() - t }
  }
  const a = run({ hook_event_name: 'UserPromptSubmit', prompt: 'add a priority flag' })
  assert.equal(a.status, 0)
  assert.equal(a.stdout, '')
  const b = run({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    tool_response: 'todo.js',
  })
  assert.equal(b.status, 0)
  assert.ok(b.ms < 1500, `hook took ${b.ms} ms`)
  for (let i = 0; i < 100 && load('codex', S).tracker.runs === 0; i++) await new Promise(r => setTimeout(r, 50))
  const s = load('codex', S)
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tasks[0]?.text, 'Add the --priority flag')
  assert.equal(s.tracker.runningSince, null)
  // Inside the tracker's own codex run the hook does nothing at all.
  const g = run({ hook_event_name: 'UserPromptSubmit', session_id: 'guarded', prompt: 'x' }, { TASK_PANE_TRACKER: '1' })
  assert.equal(g.stdout, '')
  assert.equal(fs.existsSync(path.join(dir, 'sessions', 'codex', 'guarded.json')), false)
  // Garbage on stdin: exit 0, no output.
  const bad = spawnSync(process.execPath, ['--no-warnings', path.join(SRC, 'hook.ts')], {
    input: 'nope',
    encoding: 'utf8',
    env,
  })
  assert.equal(bad.status, 0)
  assert.equal(bad.stdout, '')
})

test("a new Codex session takes over the folder's unfinished Claude Code list and tells the agent at its first prompt", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  try {
    update('claude-code', 'cc', s => {
      let x = edit({ ...s, cwd: work }, { op: 'add', text: 'Add the flag', after: null, asChild: false })
      x = edit(x, { op: 'add', text: 'Write tests', after: x.tasks[0]!.id, asChild: false })
      return { ...x, pending: [] }
    })
    const summaries: string[] = []
    handle({ ...base, cwd: work, hook_event_name: 'SessionStart' } as HookPayload, {
      ...deps,
      startSummary: s => void summaries.push(s),
    })
    assert.deepEqual(
      load('codex', S).tasks.map(t => t.text),
      ['Add the flag', 'Write tests'],
    )
    assert.deepEqual(summaries, [S])
    assert.equal(load('claude-code', 'cc').handedTo?.harness, 'codex')
    const out = handle(
      { ...base, cwd: work, hook_event_name: 'UserPromptSubmit', prompt: 'carry on' } as HookPayload,
      deps,
    )
    const ctx = out && 'hookSpecificOutput' in out ? out.hookSpecificOutput.additionalContext : ''
    assert.match(ctx, /from another coding agent \(Claude Code\)/)
    assert.match(ctx, /Still to do, in this order:\n- Add the flag\n- Write tests/)
    // A second start (a resume) doesn't take anything again.
    handle({ ...base, cwd: work, hook_event_name: 'SessionStart' } as HookPayload, {
      ...deps,
      startSummary: s => void summaries.push(s),
    })
    assert.equal(summaries.length, 1)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
