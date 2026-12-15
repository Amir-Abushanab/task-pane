// Taking a list over at session start is opt-in: these tests turn it on.
process.env.TASK_PANE_CARRY_HOURS = '6'
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PassThrough } from 'node:stream'
import { edit } from '@task-pane/core'
import { load, readEvents, update } from '@task-pane/core/node'
import { agyArgs, parseAgyJson, pickAsk, TRACKER_ENV } from '../src/ask.ts'
import { handleHook, HARNESS, TRACKER_STALE_MS, type HookPayload, type TrackRequest } from '../src/hook.ts'
import type { TOOLS } from '../src/mcp.ts'
import { callTool, handle, moveTool, serve, VIEW_MIME, VIEW_URI } from '../src/mcp.ts'
import { buildPlugin } from '../src/plugin.ts'
import { runTracker } from '../src/track.ts'
import { parseTranscript, userText } from '../src/transcript.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-test-'))
let dir = ''
let k = 0
beforeEach(() => {
  dir = path.join(root, String(++k))
  process.env.TASK_PANE_HOME = dir
  delete process.env[TRACKER_ENV]
})
after(() => {
  delete process.env.TASK_PANE_HOME
  fs.rmSync(root, { recursive: true, force: true })
})

const CONV = '11111111-2222-3333-4444-555555555555'
const base = (ev: string, extra: Partial<HookPayload> = {}): HookPayload => ({
  hookEventName: ev,
  conversationId: CONV,
  rootConversationId: CONV,
  cwd: '/work/app',
  workspacePaths: ['/work/app'],
  lastUserInput: 'Add a --priority flag to the CLI',
  ...extra,
})

function deps(now = 1_000_000) {
  const started: TrackRequest[] = []
  return { started, d: { now: () => now, spawnTracker: (r: TrackRequest) => started.push(r), env: {} } }
}

// Steps as `transcript_full.jsonl` writes them (shape seen in agy 1.5.30).
const transcript = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content:
      '<USER_REQUEST>\nAdd a --priority flag\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>',
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    content: 'I will add the flag, then test it.',
    tool_calls: [{ name: 'edit_file', args: { Path: 'cli.js' } }],
  },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'Created At: x\nCompleted At: y\nEdited cli.js' },
  {
    step_index: 3,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\nYou did not call any tools. You should continue.\n</USER_REQUEST>',
  },
  {
    step_index: 4,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    content: 'Added the flag; tests pass.',
    tool_calls: [{ name: 'finish', args: {} }],
  },
  { step_index: 5, source: 'MODEL', type: 'GENERIC', content: 'Task is complete.' },
]
  .map(s => JSON.stringify(s))
  .join('\n')

test('the transcript maps to events: user words, agent words, tools with results; nudges and finish skipped', () => {
  const t = parseTranscript(transcript)
  assert.deepEqual(
    t.events.map(e => e.kind),
    ['user', 'agent', 'tool', 'agent'],
  )
  assert.equal(t.events[0]?.kind === 'user' && t.events[0].text, 'Add a --priority flag')
  const tool = t.events[2]
  assert.ok(tool?.kind === 'tool')
  assert.equal(tool.name, 'edit_file')
  assert.equal(tool.output, 'Edited cli.js')
  assert.equal(t.finalReply, 'Added the flag; tests pass.')
  assert.equal(userText('plain'), 'plain')
  assert.deepEqual(parseTranscript('not json\n{"type":"USER_INPUT"}').events, [])
})

test('a turn: the first tool call starts one tracker, the next waits, the turn end starts another', () => {
  const { started, d } = deps()
  handleHook(base('SessionStart'), d)
  assert.deepEqual(handleHook(base('PreInvocation', { invocationNum: 0 }), d), {})
  let s = load(HARNESS, CONV)
  assert.equal(s.cwd, '/work/app')
  assert.equal(s.title, 'Add a --priority flag to the CLI')
  assert.equal(s.isWorking, true)

  handleHook(base('PostToolUse', { toolCall: { name: 'edit_file', args: { Path: 'cli.js' } }, result: 'ok' }), d)
  assert.equal(started.length, 1)
  assert.equal(started[0]?.session, CONV)
  assert.equal(started[0]?.isTurnEnd, false)
  s = load(HARNESS, CONV)
  assert.equal(s.tracker.runningSince, 1_000_000)

  // The tracker still runs: no second one, whatever the gate says.
  handleHook(
    base('PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'exit 1' }),
    d,
  )
  assert.equal(started.length, 1)

  update(HARNESS, CONV, x => ({ ...x, tracker: { ...x.tracker, runningSince: null } }))
  handleHook(base('Stop', { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }), d)
  assert.equal(started.length, 2)
  assert.equal(started[1]?.isTurnEnd, true)
  assert.equal(load(HARNESS, CONV).isWorking, false)

  const ev = readEvents(HARNESS, CONV)
  assert.deepEqual(
    ev.map(e => e.kind),
    ['user', 'tool', 'tool'],
  )
  assert.ok(ev[2]?.kind === 'tool' && ev[2].isError)
})

test('a stale tracker lock is taken over', () => {
  const { started, d } = deps(10 * TRACKER_STALE_MS)
  update(HARNESS, CONV, s => ({ ...s, tracker: { ...s.tracker, runningSince: 1 } }))
  handleHook(base('PostToolUse', { toolCall: { name: 'edit_file' } }), d)
  assert.equal(started.length, 1)
})

test('the next model call gets the pending edits once, as a system message', () => {
  const { d } = deps()
  update(HARNESS, CONV, s => {
    const added = edit(s, { op: 'add', text: 'Write the docs', after: null, asChild: false })
    return edit(added, { op: 'add', text: 'Ship it', after: null, asChild: false })
  })
  const out = handleHook(base('PreInvocation', { invocationNum: 3 }), d)
  const step = out.injectSteps?.[0]
  assert.ok(step && 'systemMessage' in step)
  assert.match(step.systemMessage.systemMessage, /added "Write the docs"/)
  assert.match(step.systemMessage.systemMessage, /added "Ship it"/)
  assert.equal(out.injectSteps?.length, 1)
  assert.deepEqual(load(HARNESS, CONV).pending, [])
  assert.deepEqual(handleHook(base('PreInvocation', { invocationNum: 4 }), d), {})
})

test('TASK_PANE_AGY_NOTE_AS=user sends the note as a user message', () => {
  const { d } = deps()
  update(HARNESS, CONV, s => edit(s, { op: 'add', text: 'Write the docs', after: null, asChild: false }))
  const out = handleHook(base('PreInvocation', { invocationNum: 1 }), { ...d, env: { TASK_PANE_AGY_NOTE_AS: 'user' } })
  assert.ok(out.injectSteps?.[0] && 'userMessage' in out.injectSteps[0])
})

test("the tracker's own agy run is ignored by our hooks", () => {
  const { started, d } = deps()
  const out = handleHook(base('PostToolUse', { toolCall: { name: 'edit_file' } }), {
    ...d,
    env: { [TRACKER_ENV]: '1' },
  })
  assert.deepEqual(out, {})
  assert.equal(started.length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'sessions')), false)
})

test("a subagent's tools count for the root's list; notes go to the root only", () => {
  const { started, d } = deps()
  update(HARNESS, CONV, s => edit(s, { op: 'add', text: 'Write the docs', after: null, asChild: false }))
  const sub = 'aaaaaaaa-2222-3333-4444-555555555555'
  const p = {
    conversationId: sub,
    rootConversationId: CONV,
    transcriptPath: `/b/brain/${sub}/.system_generated/logs/transcript_full.jsonl`,
  }
  assert.deepEqual(handleHook(base('PreInvocation', { ...p, invocationNum: 0 }), d), {})
  handleHook(base('PostToolUse', { ...p, toolCall: { name: 'read_file' } }), d)
  assert.equal(started[0]?.session, CONV)
  assert.equal(started[0]?.transcriptPath, `/b/brain/${CONV}/.system_generated/logs/transcript_full.jsonl`)
  assert.equal(load(HARNESS, CONV).pending.length, 1)
  assert.equal(fs.existsSync(path.join(dir, 'sessions', HARNESS, `${sub}.json`)), false)
})

test('the tracker merges onto the list as it is when the answer comes back', async () => {
  const tp = path.join(dir, 'transcript_full.jsonl')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(tp, transcript)
  update(HARNESS, CONV, s => ({ ...s, tracker: { ...s.tracker, runningSince: 5 } }))
  let prompt = ''
  await runTracker({ session: CONV, transcriptPath: tp, isTurnEnd: true }, async q => {
    prompt = q
    // The person adds a task while the model thinks.
    update(HARNESS, CONV, s => edit(s, { op: 'add', text: 'Mine', after: null, asChild: false }))
    return {
      text: '{"add":[{"ref":"n1","text":"Add the --priority flag","status":"done"}],"status":{},"remove":[]}',
      inTokens: 10,
      outTokens: 5,
      model: 'fake',
    }
  })
  assert.match(prompt, /Agent ran edit_file/)
  assert.match(prompt, /Added the flag; tests pass\./)
  const s = load(HARNESS, CONV)
  assert.deepEqual(s.tasks.map(t => t.text).sort(), ['Add the --priority flag', 'Mine'])
  assert.equal(s.tracker.runningSince, null)
  assert.equal(s.tracker.runs, 1)
  assert.equal(s.tracker.model, 'fake')
})

test('a failed tracker records the error and releases the lock', async () => {
  update(HARNESS, CONV, s => ({ ...s, tracker: { ...s.tracker, runningSince: 5 } }))
  await runTracker({ session: CONV, transcriptPath: null, isTurnEnd: false }, async () => {
    throw new Error('agy: Individual quota reached')
  })
  const s = load(HARNESS, CONV)
  assert.equal(s.tracker.runningSince, null)
  assert.match(s.tracker.lastError ?? '', /quota/)
})

test('agy: argv, JSON output, and the ask picked from the environment', () => {
  const a = agyArgs('hi', { model: 'm', effort: 'low', timeoutMs: 90_000 })
  assert.deepEqual(a.slice(0, 2), ['--print', 'hi'])
  assert.ok(a.includes('--output-format') && a.includes('json') && a.includes('90s'))
  const j = parseAgyJson(
    'log line\n{"conversation_id":"x","status":"SUCCESS","response":"{}","usage":{"input_tokens":3}}\n',
  )
  assert.equal(j?.conversation_id, 'x')
  assert.equal(parseAgyJson('nope'), null)
  assert.equal(pickAsk({ TASK_PANE_ASK_CMD: 'cat' }).name, 'command')
  assert.equal(pickAsk({ TASK_PANE_ASK: 'anthropic' }).name, 'anthropic')
  assert.equal(pickAsk({}).name, 'agy')
})

test('a command ask runs the tracker end to end', async () => {
  const answer = '{"add":[{"ref":"n1","text":"Add the flag","status":"active"}],"status":{},"remove":[]}'
  const { ask } = pickAsk({ TASK_PANE_ASK_CMD: `cat >/dev/null; echo '${answer}'` })
  await runTracker({ session: CONV, transcriptPath: null, isTurnEnd: false }, ask)
  assert.equal(load(HARNESS, CONV).tasks[0]?.text, 'Add the flag')
})

test('MCP: tools carry the aux_pane entrypoint and app-only visibility; the view resource reads', () => {
  type R = { result?: unknown; error?: { code: number } }
  const init = handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  }) as R | null
  assert.equal(((init as R).result as { protocolVersion: string }).protocolVersion, '2025-06-18')
  const list = (handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as R).result as { tools: typeof TOOLS }
  const pane = list.tools.find(t => t.name === 'task_pane')!
  assert.equal(pane._meta.ui.resourceUri, VIEW_URI)
  assert.deepEqual(pane._meta['com.google.antigravity/ui'].entrypoints[0], { type: 'aux_pane', title: 'Tasks' })
  assert.deepEqual(list.tools.find(t => t.name === 'task_pane_edit')!._meta.ui.visibility, ['app'])
  const res = (handle({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: VIEW_URI } }) as R | null)
    ?.result as {
    contents: { mimeType: string; text: string }[]
  }
  assert.equal(res.contents[0]?.mimeType, VIEW_MIME)
  assert.match(res.contents[0]?.text ?? '', /ui\/initialize/)
  assert.equal(handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  assert.equal((handle({ jsonrpc: '2.0', id: 4, method: 'nope' }) as R | null)?.error?.code, -32601)
})

test('MCP: the view reads and edits the newest session through core, queueing notes', () => {
  update(HARNESS, 'older', s => ({ ...s, title: 'old one' }))
  update(HARNESS, CONV, s => ({ ...s, title: 'new one' }))
  const empty = callTool('task_pane_state', {}).structuredContent as { session: string; sessions: unknown[] }
  assert.equal(empty.session, CONV)
  assert.equal(empty.sessions.length, 2)

  callTool('task_pane_edit', { op: { op: 'add', text: 'First', after: null, asChild: false } })
  callTool('task_pane_edit', { op: { op: 'add', text: 'Second', after: null, asChild: false } })
  let st = callTool('task_pane_state', { session: CONV }).structuredContent as {
    rows: { id: string; text: string }[]
    pending: number
  }
  assert.deepEqual(
    st.rows.map(r => r.text),
    ['First', 'Second'],
  )
  const [a, b] = st.rows
  callTool('task_pane_edit', { session: CONV, op: { op: 'drop', id: b!.id, target: a!.id, pos: 'child' } })
  callTool('task_pane_edit', { session: CONV, op: { op: 'toggle', id: a!.id } })
  st = callTool('task_pane_state', { session: CONV }).structuredContent as typeof st & { summary: { done: number } }
  assert.equal((st as unknown as { summary: { done: number } }).summary.done, 2)
  assert.equal(st.pending, 4)
  const copy = callTool('task_pane_edit', { session: CONV, op: { op: 'copy' } }) as {
    structuredContent: { markdown: string }
  }
  assert.equal(copy.structuredContent.markdown, '- [x] First\n  - [x] Second')
  assert.equal(callTool('task_pane_edit', { session: CONV, op: { op: 'bogus' } }).isError, true)
  assert.equal(
    callTool('task_pane_state', { session: 'older' }).structuredContent &&
      (callTool('task_pane_state', { session: 'older' }).structuredContent as { session: string }).session,
    'older',
  )
})

test('MCP over stdio: newline-delimited JSON-RPC', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const rl = serve(input, output)
  const lines: string[] = []
  output.on('data', d => lines.push(...String(d).trim().split('\n')))
  input.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_pane', arguments: {} } })}\n`,
  )
  input.write('garbage\n')
  await new Promise(r => setTimeout(r, 50))
  rl.close()
  const first = JSON.parse(lines[0]!) as { id: number; result: { content: { text: string }[] } }
  assert.equal(first.id, 1)
  assert.match(first.result.content[0]!.text, /No Antigravity session|Task pane/)
  assert.equal((JSON.parse(lines[1]!) as { error: { code: number } }).error.code, -32700)
})

test('the plugin folder: manifest, hooks at the root, MCP config and launcher with absolute paths', () => {
  const out = path.join(dir, 'plugin', 'task-pane')
  buildPlugin(out, { node: '/opt/node', cli: "/x/it's/cli.ts", agy: '/bin/agy' })
  const hooks = JSON.parse(fs.readFileSync(path.join(out, 'hooks.json'), 'utf8'))
  assert.deepEqual(Object.keys(hooks['task-pane']), ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'])
  assert.equal(hooks['task-pane'].PostToolUse[0].matcher, '*')
  assert.equal(hooks['task-pane'].Stop[0].command, './bin/task-pane-agy hook')
  const mcp = JSON.parse(fs.readFileSync(path.join(out, 'mcp_config.json'), 'utf8'))
  assert.deepEqual(mcp.mcpServers.pane.args, ["/x/it's/cli.ts", 'mcp'])
  const launcher = fs.readFileSync(path.join(out, 'bin', 'task-pane-agy'), 'utf8')
  assert.match(launcher, /exec '\/opt\/node' '\/x\/it'\\''s\/cli\.ts' "\$@"/)
  assert.ok(fs.statSync(path.join(out, 'bin', 'task-pane-agy')).mode & 0o100)
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'plugin.json'), 'utf8')).name, 'task-pane')
})

test('the hook command answers fast and fails open', () => {
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts')
  const env = { ...process.env, TASK_PANE_HOME: dir }
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [cli, 'hook'], {
    input: JSON.stringify(base('SessionStart')),
    env,
    encoding: 'utf8',
  })
  const ms = Date.now() - t0
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), '{}')
  assert.ok(ms < 1500, `hook took ${ms} ms`)
  const bad = spawnSync(process.execPath, [cli, 'hook'], { input: '{not json', env, encoding: 'utf8' })
  assert.equal(bad.status, 0)
  assert.equal(bad.stdout.trim(), '{}')
})

test("a new conversation takes over the folder's unfinished Codex list and injects the handoff note first", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  try {
    update('codex', 'cx', s => ({
      ...edit({ ...s, cwd: work }, { op: 'add', text: 'Fix the parser', after: null, asChild: false }),
      pending: [],
    }))
    const { started, d } = deps()
    handleHook(base('SessionStart', { cwd: work, workspacePaths: [work] }), d)
    assert.deepEqual(
      load(HARNESS, CONV).tasks.map(t => t.text),
      ['Fix the parser'],
    )
    assert.equal(started[0]?.isSummary, true)
    const out = handleHook(base('PreInvocation', { cwd: work, workspacePaths: [work], invocationNum: 0 }), d)
    assert.match(JSON.stringify(out), /from another coding agent \(Codex\)/)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('the view gives a list away or takes one over, through the choices and move tools', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'))
  try {
    update(HARNESS, CONV, s => ({ ...s, cwd: work }))
    update('codex', 'cx', s => ({
      ...edit({ ...s, cwd: work, title: 'Release prep' }, { op: 'add', text: 'Tag it', after: null, asChild: false }),
      pending: [],
    }))
    const c = callTool('task_pane_choices', { session: CONV }).structuredContent as {
      mode: string
      options: { label: string; token: string }[]
    }
    assert.equal(c.mode, 'take')
    assert.match(c.options[0]!.label, /^Codex "Release prep"/)
    const r = (await moveTool({ session: CONV, verb: 'take', target: c.options[0]!.token }, async () => ({
      text: '- not tagged yet',
    }))) as { structuredContent: { message: string } }
    assert.equal(
      r.structuredContent.message,
      "Took over Codex's list (1 task). The agent will see it at its next step.",
    )
    assert.equal(load(HARNESS, CONV).handoff?.summary, '- not tagged yet')
    // Over JSON-RPC too: the move answers once the summary is in (here a stub command, not agy).
    process.env.TASK_PANE_ASK_CMD = 'true'
    const viaRpc = await handle({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'task_pane_move', arguments: { session: CONV, verb: 'give', target: 'codex' } },
    })
    assert.match(JSON.stringify(viaRpc), /Gave this list to Codex/)
  } finally {
    delete process.env.TASK_PANE_ASK_CMD
    fs.rmSync(work, { recursive: true, force: true })
  }
})
