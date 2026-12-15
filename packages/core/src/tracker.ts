// The side tracker: one cheap model call over a digest of the conversation,
// merged into the list. Harness-neutral: the adapter supplies `ask`.
import { looksLikePlan, markNew, mergeSync, parseSync, syncPrompt, type SyncAnswer } from './tasks.ts'
import type { Task } from './types.ts'

export type AskResult = { text: string; inTokens?: number; outTokens?: number; model?: string }
/** Ask a cheap model one question and return its answer. */
export type Ask = (prompt: string, signal?: AbortSignal) => Promise<AskResult>

export type TrackInput = {
  tasks: readonly Task[]
  /** A digest of the latest part of the conversation (see `digestEvents`). */
  digest: string
  /** The agent's final reply of the turn, when the turn just ended. */
  finalReply?: string
  ask: Ask
  /** The person is away: tasks the tracker adds are marked new. */
  isAway?: boolean
  newId?: () => string
  signal?: AbortSignal
}

export type TrackResult = {
  tasks: Task[]
  isChanged: boolean
  /** The answer could not be read: the list is unchanged. */
  isUnreadable: boolean
  /**
   * The tracker's answer, to merge onto the list as it is now with `mergeTracked`
   * when the person may have edited it during the call.
   */
  answer: SyncAnswer | null
  usage: { inTokens: number; outTokens: number; model: string | null }
}

let seq = 0
export const newId = () => `t${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`

export async function track(i: TrackInput): Promise<TrackResult> {
  const prompt = syncPrompt(i.tasks, i.finalReply, i.digest)
  const a = await i.ask(prompt, i.signal)
  const usage = { inTokens: a.inTokens ?? 0, outTokens: a.outTokens ?? 0, model: a.model ?? null }
  const answer = parseSync(a.text)
  if (!answer) return { tasks: [...i.tasks], isChanged: false, isUnreadable: true, answer: null, usage }
  const tasks = mergeTracked(i.tasks, answer, i.isAway ?? false, i.newId)
  return { tasks, isChanged: JSON.stringify(tasks) !== JSON.stringify(i.tasks), isUnreadable: false, answer, usage }
}

/** Merges a tracker answer onto a list: use it on the current list after a slow call. */
export function mergeTracked(
  current: readonly Task[],
  answer: SyncAnswer,
  isAway = false,
  id: () => string = newId,
): Task[] {
  return markNew(current, mergeSync(current, answer, id), isAway)
}

/**
 * When to run the tracker, the Claude Code mod's rule: after the first tool
 * call of a turn, then at most every `every` tool calls and `gapMs`, and once
 * when a turn that used tools ends. A manual sync always runs.
 */
export type Gate = { toolsSince: number; lastRunAt: number; turnHasRun: boolean; turnUsedTools: boolean }
export const freshGate = (): Gate => ({ toolsSince: 0, lastRunAt: 0, turnHasRun: false, turnUsedTools: false })

export function gate(
  g: Gate,
  ev: 'turnStart' | 'tool' | 'turnEnd' | 'manual',
  now: number,
  opt: { every?: number; gapMs?: number; reply?: string | null } = {},
): { gate: Gate; isDue: boolean } {
  const every = opt.every ?? 4
  const gapMs = opt.gapMs ?? 30_000
  if (ev === 'turnStart')
    return { gate: { ...g, toolsSince: 0, turnHasRun: false, turnUsedTools: false }, isDue: false }
  if (ev === 'manual') return { gate: { ...g, toolsSince: 0, lastRunAt: now }, isDue: true }
  if (ev === 'turnEnd') {
    // A turn that used tools, or one that ends with a written plan (it is adjusted as the person answers).
    const isDue = g.turnUsedTools || looksLikePlan(opt.reply)
    return {
      gate: { ...g, toolsSince: 0, lastRunAt: isDue ? now : g.lastRunAt, turnHasRun: false, turnUsedTools: false },
      isDue,
    }
  }
  const n = { ...g, toolsSince: g.toolsSince + 1, turnUsedTools: true }
  const isDue = !g.turnHasRun || (n.toolsSince >= every && now - g.lastRunAt >= gapMs)
  return { gate: isDue ? { ...n, toolsSince: 0, lastRunAt: now, turnHasRun: true } : n, isDue }
}
