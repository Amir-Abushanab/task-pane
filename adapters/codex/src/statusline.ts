// A Codex status-line provider: a stdio MCP server whose one tool advertises a
// `statusline` entrypoint. Codex reads the resource about once a second with
// the shown thread's id, and we answer with a small UI tree from that thread's
// session file. Read-only: edits happen in the tmux pane (`task-pane watch`).
import * as readline from 'node:readline'
import { rows, summary, type Session, type Status } from '@task-pane/core'
import { load, sessionPath } from '@task-pane/core/node'
import * as fs from 'node:fs'
import { HARNESS } from './state.ts'

export const URI = 'ui://task-pane/footer'
const STATE_KEY = 'com.openai/codex-statusline-state'

export const TOOL = {
  name: 'task_pane_statusline',
  title: 'task-pane',
  description: 'Footer view of the task-pane list. For the Codex status line only; it does nothing when called.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: URI }] } },
}

type El = string | { type: string; props?: Record<string, unknown>; children?: (El | null)[] }

const TASK_MARK: Record<Status, string> = { done: '✔', active: '▶', pending: '○' }
const SEPARATOR = ' · '
// Codex accepts 16 KiB of text per footer. Leave room for the count and tracker state.
const MAX_CHECKLIST_BYTES = 15 * 1024

/** The footer wraps a checklist within the available terminal space. */
export function render(s: Session | null): El | null {
  if (!s || !s.tasks.length) {
    if (s?.tracker.runningSince)
      return { type: 'text', props: { color: 'status-metadata' }, children: ['Tasks · tracking…'] }
    return null
  }
  const { done, total } = summary(s)
  const children: El[] = [{ type: 'bold', children: [`Tasks ${done}/${total}`] }]
  if (s.pending.length) {
    const edits = `${s.pending.length} edit${s.pending.length > 1 ? 's' : ''} queued`
    children.push({ type: 'text', props: { color: 'yellow' }, children: [SEPARATOR + edits] })
  }
  if (s.tracker.runningSince) children.push(`${SEPARATOR}tracking…`)
  if (s.tracker.lastError) children.push(`${SEPARATOR}⚠ tracker error`)

  const tasks = rows(s.tasks, true)
  const labels: string[] = []
  let bytes = 0
  for (const task of tasks) {
    const text = task.text.replace(/[\s\p{Cc}\p{Cs}]+/gu, ' ').trim()
    const label = `${task.depth ? '↳ ' : ''}${TASK_MARK[task.status]} ${text}`
    bytes += Buffer.byteLength(SEPARATOR + label)
    if (bytes > MAX_CHECKLIST_BYTES) break
    labels.push(label)
  }
  if (labels.length < tasks.length) labels.push(`… ${tasks.length - labels.length} more`)
  children.push(SEPARATOR + labels.join(SEPARATOR))
  return { type: 'text', children }
}

function readSession(thread: unknown): Session | null {
  if (typeof thread !== 'string' || !thread) return null
  if (!fs.existsSync(sessionPath(HARNESS, thread))) return null
  return load(HARNESS, thread)
}

type Req = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> }

export function respond(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'task-pane', version: '0.1.0' },
      }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: [TOOL] }
    case 'tools/call':
      if (params.name !== TOOL.name) throw new RangeError('Unknown tool')
      return {
        content: [
          {
            type: 'text',
            text: 'This tool feeds the Codex status line. Open the task-pane side pane to edit the checklist.',
          },
        ],
      }
    case 'resources/list':
      return { resources: [{ name: 'footer', uri: URI, mimeType: 'application/json' }] }
    case 'resources/templates/list':
      return { resourceTemplates: [] }
    case 'resources/read': {
      if (params.uri !== URI) throw new RangeError('Unknown resource')
      const meta = (params._meta ?? {}) as Record<string, unknown>
      const state = (meta[STATE_KEY] ?? {}) as { thread?: { id?: unknown } }
      const tree = render(readSession(state.thread?.id))
      return { contents: [{ uri: URI, mimeType: 'application/json', text: JSON.stringify(tree) }] }
    }
    default:
      throw new ReferenceError(method)
  }
}

function serve() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    if (!line.trim()) return
    let req: Req
    try {
      req = JSON.parse(line) as Req
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      )
      return
    }
    if (req.id === undefined || typeof req.method !== 'string') return // a notification
    const reply: Record<string, unknown> = { jsonrpc: '2.0', id: req.id }
    try {
      reply.result = respond(req.method, req.params ?? {})
    } catch (e) {
      reply.error =
        e instanceof ReferenceError
          ? { code: -32601, message: 'Method not found' }
          : { code: -32602, message: e instanceof Error ? e.message : 'Invalid params' }
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`)
  })
  rl.on('close', () => process.exit(0))
}

if (process.argv[1] === import.meta.filename) serve()
