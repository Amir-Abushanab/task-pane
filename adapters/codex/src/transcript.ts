// The tracker's view of the conversation. The hook log is the spine (prompts,
// tool calls, final replies); Codex's rollout file adds what hooks never see,
// the agent's commentary between tool calls ("Now I'll add the flag…"). The
// rollout format is not a stable interface, so anything unreadable is skipped.
import * as fs from 'node:fs'
import type { AgentEvent } from '@task-pane/core'
import type { LoggedEvent } from './handle.ts'

const TAIL_BYTES = 512 * 1024

/** The agent's messages in the last part of a rollout file, with their times. */
export function transcriptMessages(file: string | null, sinceMs = 0): LoggedEvent[] {
  if (!file) return []
  let text: string
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const start = Math.max(0, size - TAIL_BYTES)
      const buf = Buffer.alloc(size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      text = buf.toString('utf8')
      if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
  const out: LoggedEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"assistant"')) continue
    let o: { timestamp?: string; type?: string; payload?: { type?: string; role?: string; content?: unknown } }
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const p = o.payload
    if (o.type !== 'response_item' || p?.type !== 'message' || p.role !== 'assistant' || !Array.isArray(p.content))
      continue
    const said = p.content
      .flatMap(c =>
        typeof c === 'object' && c !== null && typeof (c as { text?: unknown }).text === 'string'
          ? [(c as { text: string }).text]
          : [],
      )
      .join('\n')
      .trim()
    const at = o.timestamp ? Date.parse(o.timestamp) : NaN
    if (said && Number.isFinite(at) && at >= sinceMs) out.push({ kind: 'agent', text: said, at })
  }
  return out
}

/**
 * The hook log with the transcript's agent messages slotted in by time. A
 * message the log already has (a final reply) is not repeated.
 */
export function mergeEvents(log: readonly LoggedEvent[], said: readonly LoggedEvent[]): AgentEvent[] {
  const known = new Set(log.flatMap(e => (e.kind === 'agent' ? [e.text.trim()] : [])))
  const extra = said.filter(e => e.kind === 'agent' && !known.has(e.text.trim()))
  if (!extra.length) return log.map(strip)
  // Events without a time inherit the one before them, keeping log order.
  let t = 0
  const timed = log.map((e, i) => {
    t = typeof e.at === 'number' ? e.at : t
    return { e, at: t, i, src: 0 }
  })
  const all = [...timed, ...extra.map((e, i) => ({ e, at: e.at ?? 0, i, src: 1 }))]
  all.sort((a, b) => a.at - b.at || a.src - b.src || a.i - b.i)
  return all.map(x => strip(x.e))
}

const strip = (e: LoggedEvent): AgentEvent => {
  const { at: _, ...rest } = e
  return rest as AgentEvent
}
