// Antigravity's own record of a conversation: `transcriptPath` in every hook
// payload points at `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`,
// one step per line. Undocumented format, read tolerantly: anything we cannot
// map is skipped, and the tracker falls back to our own event log.
import * as fs from 'node:fs'
import type { AgentEvent } from '@task-pane/core'

type Step = {
  step_index?: number
  source?: string
  type?: string
  content?: unknown
  tool_calls?: { name?: unknown; args?: unknown }[]
}

/** The newest `maxBytes` of a file, cut at a line start. */
export function readTail(file: string, maxBytes = 1_000_000): string {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const text = buf.toString('utf8')
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** The user's words from a USER_INPUT step: what sits inside <USER_REQUEST>, without the metadata. */
export function userText(content: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)
  return (m ? m[1]! : content.replace(/<ADDITIONAL_METADATA>[\s\S]*$/, '')).trim()
}

/** Harness nudges that arrive as user steps but are not the person talking. */
const isNudge = (t: string) => /^You did not call any tools\b/.test(t)

/** Tool result steps open with timing lines; drop them. */
const toolOutput = (content: string) => content.replace(/^(Created At|Completed At): .*\n?/gm, '').trim()

/** Tools of the harness itself that say nothing about the work. */
const QUIET_TOOLS = new Set(['finish'])

export function parseTranscript(text: string): { events: AgentEvent[]; finalReply: string | null } {
  const events: AgentEvent[] = []
  let finalReply: string | null = null
  let lastTool: Extract<AgentEvent, { kind: 'tool' }> | null = null
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let s: Step
    try {
      s = JSON.parse(line) as Step
    } catch {
      continue
    }
    const content = typeof s.content === 'string' ? s.content : ''
    if (s.type === 'USER_INPUT') {
      const t = userText(content)
      if (t && !isNudge(t)) events.push({ kind: 'user', text: t })
      lastTool = null
      finalReply = null
    } else if (s.type === 'PLANNER_RESPONSE') {
      if (content.trim()) {
        events.push({ kind: 'agent', text: content })
        finalReply = content
      }
      lastTool = null
      for (const c of Array.isArray(s.tool_calls) ? s.tool_calls : []) {
        const name = typeof c?.name === 'string' ? c.name : 'tool'
        if (QUIET_TOOLS.has(name)) continue
        lastTool = { kind: 'tool', name, input: c.args }
        events.push(lastTool)
      }
    } else if (s.source === 'MODEL' && lastTool && lastTool.output === undefined && content) {
      // The step after a tool call holds its result.
      lastTool.output = toolOutput(content)
      lastTool = null
    }
  }
  return { events, finalReply }
}

export function readTranscript(file: string | null | undefined, maxBytes?: number) {
  if (!file) return { events: [], finalReply: null }
  return parseTranscript(readTail(file, maxBytes))
}
