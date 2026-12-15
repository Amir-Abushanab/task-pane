// Which model the tracker asks. It should be cheap and quick: the tracker
// reads a digest and answers with a small JSON object.
import type { ModelInfo, ModelRef } from './host.ts'

/** Names of the small, cheap tiers across providers. */
const SMALL = /(?:^|[-_.\s])(?:haiku|flash|mini|nano|lite|small|lightning|fast|air)(?=$|[-_.\s\d])/i
/**
 * Free gateway models answer the agent loop but refuse stateless generation
 * ("Free models work in OpenCode", seen live on 2.5.1); contributor models
 * are previews. Neither is a dependable tracker.
 */
const SKIP = /free|contributor/i

const price = (m: ModelInfo) => {
  const c = m.cost?.[0]
  return c ? c.input + c.output * 4 : Number.POSITIVE_INFINITY
}

/**
 * Small models known to answer a short JSON task quickly and reliably come
 * first; the rest by price. (Live on 2.5.1 the cheapest pick, hy4-flash, took
 * 3 to 40 s; Claude Haiku is the tracker the Claude Code mod uses.)
 */
const RELIABLE = [/haiku/i, /gemini.*flash/i, /gpt.*mini/i, /deepseek.*flash/i]
const rank = (m: ModelInfo) => {
  const i = RELIABLE.findIndex(r => r.test(m.id))
  return i < 0 ? RELIABLE.length : i
}

/** "provider/model" or "provider/model#variant" as a ref, or null. */
export function parseRef(s: unknown): ModelRef | null {
  if (typeof s !== 'string') return null
  const m = /^([^/\s]+)\/([^#\s]+)(?:#(\S+))?$/.exec(s.trim())
  if (!m) return null
  return m[3] ? { providerID: m[1]!, id: m[2]!, variant: m[3] } : { providerID: m[1]!, id: m[2]! }
}

export const refLabel = (r: ModelRef) => `${r.providerID}/${r.id}${r.variant ? `#${r.variant}` : ''}`

const usable = (m: ModelInfo) =>
  m.enabled !== false &&
  (m.type === undefined || m.type === 'chat') &&
  m.status !== 'deprecated' &&
  !SKIP.test(`${m.id} ${m.name ?? ''}`)

/**
 * The models to try, best first: the one the person set, then the cheapest
 * small model of the session's own provider (same login), then the cheapest
 * small model anywhere, then the session's own model.
 */
export function candidates(
  models: readonly ModelInfo[],
  current: ModelRef | null,
  override: ModelRef | null,
  max = 4,
): ModelRef[] {
  const out: ModelRef[] = []
  const add = (r: ModelRef | null | undefined) => {
    if (!r || out.some(o => o.providerID === r.providerID && o.id === r.id)) return
    out.push(
      r.variant ? { providerID: r.providerID, id: r.id, variant: r.variant } : { providerID: r.providerID, id: r.id },
    )
  }
  add(override)
  const small = models
    .filter(m => usable(m) && SMALL.test(`${m.id} ${m.name ?? ''}`))
    .sort((a, b) => rank(a) - rank(b) || price(a) - price(b))
  if (current) for (const m of small.filter(m => m.providerID === current.providerID).slice(0, 2)) add(m)
  for (const m of small.slice(0, 2)) add(m)
  if (current && !SKIP.test(current.id)) add(current)
  if (!out.length) add(current)
  return out.slice(0, max)
}
