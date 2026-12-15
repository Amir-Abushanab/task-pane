// What the agent did, in a form every harness can produce: the tracker reads a
// digest of these, so an adapter only has to map its own messages and hook
// payloads onto three kinds.

export type AgentEvent = (
  | { kind: 'user'; text: string }
  | { kind: 'agent'; text: string }
  | { kind: 'tool'; name: string; input?: unknown; output?: unknown; isError?: boolean }
) & {
  /** When it happened (ms since the epoch), if the adapter knows. */
  at?: number
}

const short = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const asText = (v: unknown): string => {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v))
    return v
      .map(x =>
        typeof x === 'object' && x !== null && 'text' in x ? String((x as { text: unknown }).text) : asText(x),
      )
      .join(' ')
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/**
 * A digest for the tracker: what each side said (trimmed), each tool call by
 * name with its input's opening, each result's opening. Keeps the newest part
 * when it runs past `maxChars`. Same format as the Claude Code mod's digest.
 */
export function digestEvents(events: readonly AgentEvent[], maxChars = 12_000): string {
  const lines: string[] = []
  for (const e of events) {
    if (e.kind === 'user') lines.push(`User: ${short(e.text, 1500)}`)
    else if (e.kind === 'agent') lines.push(`Agent: ${short(e.text, 1500)}`)
    else {
      lines.push(`Agent ran ${e.name}: ${short(asText(e.input ?? {}), 200)}`)
      if (e.output !== undefined) lines.push(`  ${e.isError ? 'failed' : 'result'}: ${short(asText(e.output), 200)}`)
    }
  }
  let out = lines.join('\n')
  if (out.length > maxChars) out = `…\n${out.slice(out.length - maxChars)}`
  return out
}

/** Whether a batch of events holds anything the tracker should look at. */
export const hasWork = (events: readonly AgentEvent[]) => events.some(e => e.kind === 'tool' || e.kind === 'agent')
