// pi's messages and session entries, read as task-pane's harness-neutral shapes.
// Pure: no pi runtime needed, so the tests drive it with plain objects.
import { normalize, type AgentEvent, type Task } from '@task-pane/core'

/** The custom entry that mirrors the list into pi's session, so branches and forks keep theirs. */
export const SNAPSHOT_TYPE = 'task-pane'
/** The custom message that carries the person's edits to the agent. */
export const NOTE_TYPE = 'tasklist-edit'

type Block = { type?: unknown; text?: unknown; name?: unknown; id?: unknown; arguments?: unknown }
type Msg = {
  role?: unknown
  content?: unknown
  toolCallId?: unknown
  toolName?: unknown
  isError?: unknown
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Block[])
    .flatMap(b => (b && b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    .join('\n')
}

/**
 * Builds the event list the tracker digests. Tool results attach to the call
 * that made them, matched by id, so the digest reads call-then-result.
 */
export class EventLog {
  events: AgentEvent[] = []
  private calls = new Map<string, Extract<AgentEvent, { kind: 'tool' }>>()
  /** The text of the last assistant message: the turn's final reply when it ends. */
  lastReply = ''

  private readonly max: number

  constructor(max = 400) {
    this.max = max
  }

  clear() {
    this.events = []
    this.calls.clear()
    this.lastReply = ''
  }

  private push(e: AgentEvent) {
    this.events.push(e)
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max)
  }

  /** One pi message (`AgentMessage`): user, assistant, toolResult; other roles are skipped. */
  add(m0: unknown) {
    if (typeof m0 !== 'object' || m0 === null) return
    const m = m0 as Msg
    if (m.role === 'user') {
      const text = textOf(m.content).trim()
      if (text) this.push({ kind: 'user', text })
      return
    }
    if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? (m.content as Block[]) : []
      const said: string[] = []
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          said.push(b.text)
          this.push({ kind: 'agent', text: b.text })
        } else if (b.type === 'toolCall' && typeof b.name === 'string') {
          const e: Extract<AgentEvent, { kind: 'tool' }> = { kind: 'tool', name: b.name, input: b.arguments ?? {} }
          if (typeof b.id === 'string') this.calls.set(b.id, e)
          this.push(e)
        }
      }
      if (said.length) this.lastReply = said.join('\n')
      return
    }
    if (m.role === 'toolResult') {
      const id = typeof m.toolCallId === 'string' ? m.toolCallId : ''
      const output = textOf(m.content)
      const isError = m.isError === true
      const call = this.calls.get(id)
      if (call) {
        call.output = output
        call.isError = isError
        this.calls.delete(id)
      } else {
        this.push({ kind: 'tool', name: typeof m.toolName === 'string' ? m.toolName : 'tool', output, isError })
      }
    }
  }
}

type Entry = { type?: unknown; message?: unknown; customType?: unknown; data?: unknown }

/** The conversation on the current branch, as events. */
export function eventsFromBranch(entries: readonly unknown[], log = new EventLog()): EventLog {
  log.clear()
  for (const e of entries as Entry[]) if (e && e.type === 'message') log.add(e.message)
  return log
}

/** The list as last mirrored on this branch, or null when the branch has none. */
export function snapshotFromBranch(entries: readonly unknown[]): Task[] | null {
  let found: Task[] | null = null
  for (const e of entries as Entry[]) {
    if (!e || e.type !== 'custom' || e.customType !== SNAPSHOT_TYPE) continue
    const tasks = (e.data as { tasks?: unknown } | undefined)?.tasks
    if (Array.isArray(tasks)) found = tasks as Task[]
  }
  return found ? normalize(found) : null
}

/** The first thing the person asked, as a title for the pane's session list. */
export function titleFromBranch(entries: readonly unknown[]): string | null {
  for (const e of entries as Entry[]) {
    if (!e || e.type !== 'message') continue
    const m = e.message as Msg | undefined
    if (m?.role !== 'user') continue
    const t = textOf(m.content).replace(/\s+/g, ' ').trim()
    if (t) return t.length > 80 ? `${t.slice(0, 79)}…` : t
  }
  return null
}
