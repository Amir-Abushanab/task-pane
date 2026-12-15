// The tracker's model: a cheap one from the provider the person already uses,
// called through pi's own model registry so it shares their login.
import type { Ask } from '@task-pane/core'

/** The parts of a pi model this file reads. */
export type ModelLike = {
  id: string
  provider: string
  type?: string
  input?: readonly string[]
  cost?: { input?: number; output?: number }
}

/** The parts of `ctx.modelRegistry` this file uses. */
export type RegistryLike<M extends ModelLike = ModelLike> = {
  getAvailable(): M[]
  find(provider: string, id: string): M | undefined
  streamSimple(model: M, context: unknown, options?: unknown): { result(): Promise<unknown> }
}

// Small, fast tiers across providers. Order is preference.
const CHEAP = [/haiku/i, /flash-lite|flash/i, /\bmini\b|-mini|nano/i, /\blite\b|-lite|small|fast|luna/i]
// Ids that name something other than a general chat model, or an unstable one.
const SKIP = /preview|deep-research|robotics|customtools|realtime|audio|image|search|embed|tts|transcribe|codex/i

const costOf = (m: ModelLike) => (m.cost?.input ?? 0) + (m.cost?.output ?? 0) / 4

/** Newer versions first: claude-haiku-5-5 before claude-haiku-4-5-20251001. */
const newestFirst = (a: string, b: string) => b.localeCompare(a, 'en', { numeric: true })

/**
 * Which model runs the tracker.
 * 1. `override` ("provider/id" or a bare id of the current provider), when it resolves.
 * 2. The current provider's cheapest tier by name (haiku, flash, mini...), newest version,
 *    as long as it does not cost more than the current model.
 * 3. The current model itself.
 */
export function pickTrackerModel<M extends ModelLike>(
  reg: RegistryLike<M>,
  current: M | undefined,
  override?: string,
): M | undefined {
  if (override) {
    const [p, ...rest] = override.split('/')
    const found = rest.length
      ? reg.find(p!, rest.join('/'))
      : current
        ? reg.find(current.provider, override)
        : undefined
    if (found) return found
  }
  if (!current) return undefined
  const pool = reg
    .getAvailable()
    .filter(
      m =>
        m.provider === current.provider &&
        (m.type ?? 'chat') === 'chat' &&
        (m.input ?? ['text']).includes('text') &&
        !SKIP.test(m.id),
    )
  const ceiling = costOf(current)
  for (const re of CHEAP) {
    const hits = pool
      .filter(m => re.test(m.id) && (ceiling === 0 || costOf(m) <= ceiling))
      .sort((a, b) => newestFirst(a.id, b.id))
    if (hits[0]) return hits[0]
  }
  return current
}

type Assistant = {
  content?: { type?: string; text?: string }[]
  stopReason?: string
  errorMessage?: string
  provider?: string
  model?: string
  usage?: { input?: number; output?: number }
}

/** What one tracker call cost, for pi's own usage accounting. */
export type Spend = { provider: string; model: string; usage: unknown }

/** An `Ask` over pi's registry: no tools, no reasoning, a short answer. */
export function registryAsk<M extends ModelLike>(reg: RegistryLike<M>, model: M, onSpend?: (s: Spend) => void): Ask {
  return async (prompt, signal) => {
    const stream = reg.streamSimple(
      model,
      { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] },
      { maxTokens: 2048, signal },
    )
    const m = (await stream.result()) as Assistant
    if (m.usage) onSpend?.({ provider: m.provider ?? model.provider, model: m.model ?? model.id, usage: m.usage })
    if (m.stopReason === 'error' || m.stopReason === 'aborted')
      throw new Error(m.errorMessage || `tracker call ${m.stopReason}`)
    const text = (m.content ?? [])
      .flatMap(b => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
      .join('')
    return {
      text,
      inTokens: m.usage?.input ?? 0,
      outTokens: m.usage?.output ?? 0,
      model: `${model.provider}/${model.id}`,
    }
  }
}
