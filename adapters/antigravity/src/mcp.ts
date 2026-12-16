// The plugin's MCP server (stdio): an MCP App whose `aux_pane` view shows the
// list beside the conversation in the Antigravity App, and the two app-only
// tools that view calls to read and edit the list. Every edit goes through
// core's `edit`, under the session file's lock, so the tmux pane and the hooks
// see the same list. No SDK: newline-delimited JSON-RPC is all stdio MCP needs.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { edit, parseOp, seen, summary, toMarkdown, visibleRows, type Ask, type Session } from '@task-pane/core'
import {
  choiceLabel,
  giveList,
  handoffChoices,
  listSessions,
  load,
  sessionToken,
  takeList,
  update,
} from '@task-pane/core/node'
import { pickAsk } from './ask.ts'
import { HARNESS } from './hook.ts'

export const VIEW_URI = 'ui://task-pane/pane.html'
export const VIEW_MIME = 'text/html;profile=mcp-app'
const VERSION = '0.1.1'

type Json = Record<string, unknown>
type Rpc = { jsonrpc: '2.0'; id?: number | string | null; method?: string; params?: Json }

const sessionArg = {
  type: 'string',
  description: 'Antigravity conversation id. Leave it out for the most recently active one.',
}

export const TOOLS = [
  {
    name: 'task_pane',
    title: 'Task pane',
    description:
      "Opens the person's task pane (their editable view of your task list) beside the conversation. Only call it when the person asks to see the task pane.",
    inputSchema: { type: 'object', properties: { session: sessionArg }, additionalProperties: false },
    _meta: {
      ui: { resourceUri: VIEW_URI, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Tasks' }] },
    },
  },
  {
    name: 'task_pane_state',
    title: 'Task pane state',
    description: 'The task list and its sessions, for the task pane view.',
    inputSchema: {
      type: 'object',
      properties: {
        session: sessionArg,
        look: { type: 'boolean', description: 'The person is looking: clear "new" marks.' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'task_pane_edit',
    title: 'Edit the task list',
    description: "Applies one of the person's edits to the task list; the agent gets it as a note at its next step.",
    inputSchema: {
      type: 'object',
      properties: {
        session: sessionArg,
        op: {
          type: 'object',
          description:
            'A task-pane Op: {op:"toggle"|"edit"|"delete"|"add"|"up"|"down"|"indent"|"outdent"|"collapse"|"drop"|"next"|"undo"|"clear"|"send"|"hideDone"|"copy", ...}',
        },
      },
      required: ['op'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'task_pane_choices',
    title: 'Give or take a list',
    description:
      'For the view: give this list to another agent in its folder (it has open work), or take one over (it has none).',
    inputSchema: { type: 'object', properties: { session: sessionArg }, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'task_pane_move',
    title: 'Give or take a list',
    description: "For the view: moves a list between this conversation and another agent's session in the same folder.",
    inputSchema: {
      type: 'object',
      properties: {
        session: sessionArg,
        verb: { type: 'string', enum: ['take', 'give'] },
        target: { type: 'string', description: 'An agent (codex, claude, …) or an exact session, @harness/id.' },
      },
      required: ['verb'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
] as const

export type PaneState = {
  harness: string
  session: string | null
  sessions: { session: string; title: string | null; cwd: string | null; updatedAt: number }[]
  rows: ReturnType<typeof visibleRows>
  summary: ReturnType<typeof summary>
  pending: number
  isPendingUrgent: boolean
  hideDone: boolean
  isWorking: boolean
  canUndo: boolean
  tracker: Session['tracker']
}

const ours = () => listSessions().filter(s => s.harness === HARNESS)

/** The session asked for, or the most recently updated one; null when there are none. */
export function pickSession(asked: unknown): string | null {
  const all = ours()
  if (typeof asked === 'string' && asked && all.some(s => s.session === asked)) return asked
  return all[0]?.session ?? (typeof asked === 'string' && asked ? asked : null)
}

export function paneState(id: string | null): PaneState {
  const s = id ? load(HARNESS, id) : null
  return {
    harness: HARNESS,
    session: id,
    sessions: ours()
      .slice(0, 20)
      .map(({ session, title, cwd, updatedAt }) => ({ session, title, cwd, updatedAt })),
    rows: s ? visibleRows(s) : [],
    summary: s ? summary(s) : { done: 0, total: 0, current: null, newCount: 0 },
    pending: s?.pending.length ?? 0,
    isPendingUrgent: s?.isPendingUrgent ?? false,
    hideDone: s?.hideDone ?? false,
    isWorking: s?.isWorking ?? false,
    canUndo: (s?.history.length ?? 0) > 0,
    tracker: s?.tracker ?? {
      runs: 0,
      inTokens: 0,
      outTokens: 0,
      lastAt: null,
      lastError: null,
      model: null,
      runningSince: null,
    },
  }
}

const text = (t: string) => [{ type: 'text', text: t }]

function describe(st: PaneState): string {
  if (!st.session) return 'No Antigravity session has a task list yet.'
  const s = st.summary
  return `Task pane: ${s.done}/${s.total} done${s.current ? `, now: ${s.current}` : ''}.`
}

export function callTool(name: string, args: Json): Json {
  if (name === 'task_pane') {
    const st = paneState(pickSession(args.session))
    return { content: text(describe(st)), structuredContent: st }
  }
  if (name === 'task_pane_state') {
    const id = pickSession(args.session)
    if (id && args.look === true) update(HARNESS, id, s => seen(s))
    const st = paneState(id)
    return { content: text(describe(st)), structuredContent: st }
  }
  if (name === 'task_pane_edit') {
    const id = pickSession(args.session)
    const op = parseOp(args.op)
    if (!id) return { content: text('No session to edit.'), isError: true }
    if (!op) return { content: text(`Not an edit: ${JSON.stringify(args.op)}`), isError: true }
    let markdown: string | undefined
    update(HARNESS, id, s => {
      if (op.op === 'copy') markdown = toMarkdown(s.tasks)
      return edit(s, op)
    })
    const st = paneState(id)
    return {
      content: text(markdown ?? `${op.op}: ok. ${describe(st)}`),
      structuredContent: { ...st, ...(markdown !== undefined ? { markdown } : {}) },
    }
  }
  if (name === 'task_pane_choices') {
    const id = pickSession(args.session)
    if (!id) return { content: text('No session yet.'), structuredContent: { mode: 'take', options: [] } }
    const c = handoffChoices({ harness: HARNESS, session: id }, load(HARNESS, id).cwd)
    const options = c.options.map(o => ({ label: choiceLabel(o), token: sessionToken(o) }))
    return {
      content: text(`${c.mode}: ${options.map(o => o.label).join(', ') || 'none'}`),
      structuredContent: { mode: c.mode, options },
    }
  }
  return { content: text(`Unknown tool ${name}`), isError: true }
}

/** `task_pane_move`: async, since the summary comes from the tracker's model. */
export async function moveTool(args: Json, ask: Ask | null = pickAsk().ask): Promise<Json> {
  const id = pickSession(args.session)
  if (!id) return { content: text('No session yet.'), isError: true }
  const me = { harness: HARNESS, session: id, cwd: load(HARNESS, id).cwd }
  const target = typeof args.target === 'string' ? args.target : undefined
  const r = await (args.verb === 'give' ? giveList(me, target, { ask }) : takeList(me, target, { ask }))
  return { content: text(r.text), structuredContent: { ...paneState(id), message: r.text } }
}

export function viewHtml(): string {
  return fs.readFileSync(path.join(import.meta.dirname, 'view.html'), 'utf8')
}

/** One JSON-RPC message in, its response out (null for notifications). */
export function handle(msg: Rpc): Rpc | null | Promise<Rpc> {
  const { id, method } = msg
  const params = msg.params ?? {}
  const ok = (result: unknown): Rpc => ({ jsonrpc: '2.0', id, result }) as Rpc
  const fail = (code: number, message: string): Rpc => ({ jsonrpc: '2.0', id, error: { code, message } }) as Rpc
  if (id === undefined || id === null) return null
  try {
    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': {} } },
          serverInfo: { name: 'task-pane', title: 'task-pane', version: VERSION },
        })
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: TOOLS })
      case 'tools/call':
        if (params.name === 'task_pane_move')
          return moveTool((params.arguments as Json | undefined) ?? {}).then(ok, e =>
            fail(-32603, (e as Error).message),
          )
        return ok(callTool(String(params.name), (params.arguments as Json | undefined) ?? {}))
      case 'resources/list':
        return ok({ resources: [{ uri: VIEW_URI, name: 'task-pane', title: 'Task pane', mimeType: VIEW_MIME }] })
      case 'resources/templates/list':
        return ok({ resourceTemplates: [] })
      case 'resources/read':
        if (params.uri !== VIEW_URI) return fail(-32602, `Unknown resource ${String(params.uri)}`)
        return ok({
          contents: [{ uri: VIEW_URI, mimeType: VIEW_MIME, text: viewHtml(), _meta: { ui: { prefersBorder: false } } }],
        })
      case 'prompts/list':
        return ok({ prompts: [] })
      default:
        return fail(-32601, `Method not found: ${method}`)
    }
  } catch (e) {
    return fail(-32603, (e as Error).message)
  }
}

export function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const rl = readline.createInterface({ input })
  rl.on('line', line => {
    if (!line.trim()) return
    let msg: Rpc
    try {
      msg = JSON.parse(line) as Rpc
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
      return
    }
    const r = handle(msg)
    // Answers go out in order, except a move, which answers once its summary is in.
    if (r instanceof Promise) void r.then(x => output.write(`${JSON.stringify(x)}\n`))
    else if (r) output.write(`${JSON.stringify(r)}\n`)
  })
  return rl
}
