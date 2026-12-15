// OpenCode's hook payloads as task-pane's harness-neutral events.
import type { AgentEvent } from '@task-pane/core'
import type { ToolAfter } from './host.ts'

/** The text of a tool result's content parts (`Tool.Content`: text or file). */
function contentText(content: readonly unknown[] | undefined): string {
  if (!content) return ''
  return content
    .map(c => {
      if (typeof c !== 'object' || c === null) return ''
      const o = c as { type?: unknown; text?: unknown; uri?: unknown; name?: unknown }
      if (typeof o.text === 'string') return o.text
      if (o.type === 'file') return `[file ${String(o.name ?? o.uri ?? '')}]`
      return ''
    })
    .filter(Boolean)
    .join(' ')
}

export function toolEvent(e: ToolAfter): AgentEvent {
  if (e.status === 'error')
    return { kind: 'tool', name: e.tool, input: e.input, output: e.error.message ?? 'failed', isError: true }
  const text = contentText(e.result.content)
  return { kind: 'tool', name: e.tool, input: e.input, output: text || e.result.output }
}

/**
 * A session's stored messages (`ctx.session.context`) as events: how the
 * adapter catches up on a session it did not watch from the start.
 */
export function messageEvents(messages: readonly unknown[]): AgentEvent[] {
  const out: AgentEvent[] = []
  for (const m of messages) {
    if (typeof m !== 'object' || m === null) continue
    const o = m as { type?: unknown; text?: unknown; content?: unknown }
    if (o.type === 'user' && typeof o.text === 'string') out.push({ kind: 'user', text: o.text })
    if (o.type !== 'assistant' || !Array.isArray(o.content)) continue
    for (const c of o.content as unknown[]) {
      if (typeof c !== 'object' || c === null) continue
      const p = c as { type?: unknown; text?: unknown; name?: unknown; state?: unknown }
      if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) out.push({ kind: 'agent', text: p.text })
      if (p.type !== 'tool' || typeof p.name !== 'string') continue
      const st = (p.state ?? {}) as { status?: unknown; input?: unknown; content?: unknown; error?: unknown }
      if (st.status === 'error') {
        const err = st.error as { message?: unknown } | undefined
        out.push({
          kind: 'tool',
          name: p.name,
          input: st.input,
          output: typeof err?.message === 'string' ? err.message : 'failed',
          isError: true,
        })
      } else if (st.status === 'completed')
        out.push({
          kind: 'tool',
          name: p.name,
          input: st.input,
          output: contentText(Array.isArray(st.content) ? st.content : undefined),
        })
      else out.push({ kind: 'tool', name: p.name, input: st.input })
    }
  }
  return out
}
