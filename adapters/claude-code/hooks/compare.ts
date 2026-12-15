// Cost estimates and the comparison's bookkeeping: no `$`, so tests drive it.
import type { Compare, CompareEntry, Mode, Spend, Task } from '../types'

export const MODES: readonly Mode[] = ['main', 'haiku', 'mix']
export const LABELS = ['A', 'B', 'C'] as const

/** Dollars per million tokens. Cache writes are taken at 1.25× input (5-minute TTL). */
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number }

// List prices as of December 2026. Estimates only: billing is the authority.
const PRICES: readonly [RegExp, Price][] = [
  [/opus-5-5/, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
  [/haiku-5-5/, { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  [/(fable|mythos)-5-2/, { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }],
  [/sonnet-5-5/, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  [/opus-5(?!-)/, { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
]

export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

/** The estimated cost of one call, or null for a model with no known price. */
export function estimateUsd(model: string, u: Usage | undefined): number | null {
  if (!u) return 0
  const price = PRICES.find(([re]) => re.test(model))?.[1]
  if (!price) return null
  return (
    (u.input_tokens * price.input +
      (u.cache_read_input_tokens ?? 0) * price.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * price.cacheWrite +
      u.output_tokens * price.output) /
    1_000_000
  )
}

export const emptySpend = (): Spend => ({
  runs: 0,
  errors: 0,
  skippedCold: 0,
  inTokens: 0,
  cachedTokens: 0,
  outTokens: 0,
  usd: 0,
  isPriced: true,
  ms: 0,
})

/** What a call adds to a spend. */
export type Call = {
  engine: 'main' | 'haiku'
  model: string
  ms: number
  usage?: Usage
  error: string | null
  isSkipped: boolean
  isAnswered: boolean
  text: string | null
}

export function addSpend(s: Spend, c: Call): Spend {
  if (c.isSkipped) return { ...s, skippedCold: s.skippedCold + 1 }
  const usd = estimateUsd(c.model, c.usage)
  const u = c.usage
  return {
    runs: s.runs + (c.isAnswered ? 1 : 0),
    errors: s.errors + (c.error ? 1 : 0),
    skippedCold: s.skippedCold,
    inTokens: s.inTokens + (u ? u.input_tokens + (u.cache_creation_input_tokens ?? 0) : 0),
    cachedTokens: s.cachedTokens + (u?.cache_read_input_tokens ?? 0),
    outTokens: s.outTokens + (u?.output_tokens ?? 0),
    usd: s.usd + (usd ?? 0),
    isPriced: s.isPriced && usd !== null,
    ms: s.ms + c.ms,
  }
}

export function entryOf(c: Call, strategy: Mode, reason: string, at: number): CompareEntry {
  const u = c.usage
  return {
    at,
    reason,
    strategy,
    engine: c.engine,
    model: c.model,
    ms: c.ms,
    usd: estimateUsd(c.model, u),
    inTokens: u ? u.input_tokens + (u.cache_creation_input_tokens ?? 0) : 0,
    cachedTokens: u?.cache_read_input_tokens ?? 0,
    outTokens: u?.output_tokens ?? 0,
    error: c.error,
    isSkipped: c.isSkipped,
    answer: c.text,
  }
}

/** A fresh comparison: every strategy starts from the same list, shown in a random order. */
export function startCompare(
  ts: readonly Task[],
  at: number,
  random: () => number,
  label: string | null = null,
  modes: readonly Mode[] = MODES,
): Compare {
  const order = [...modes]
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const a = order[i] as Mode
    order[i] = order[j] as Mode
    order[j] = a
  }
  return {
    isOn: true,
    label,
    startedAt: at,
    order,
    lists: { main: [...ts], haiku: [...ts], mix: [...ts] },
    spend: { main: emptySpend(), haiku: emptySpend(), mix: emptySpend() },
    votes: [],
    isRevealed: false,
    log: [],
  }
}

export const usd = (n: number, isPriced = true) =>
  `${isPriced ? '' : '≥'}$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`

export const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

/** Every comparison saved, summed by strategy, as a table. */
export function report(saved: readonly Compare[]): string {
  if (saved.length === 0) return 'No comparisons saved yet. Start one with /taskpane compare.'
  const rows = MODES.map(m => {
    const spends = saved.map(c => c.spend[m])
    const runs = spends.reduce((n, s) => n + s.runs, 0)
    const total = spends.reduce((n, s) => n + s.usd, 0)
    const ms = spends.reduce((n, s) => n + s.ms, 0)
    const errors = spends.reduce((n, s) => n + s.errors, 0)
    const cold = spends.reduce((n, s) => n + s.skippedCold, 0)
    const wins = saved.reduce((n, c) => n + c.votes.filter(v => v.pick === m).length, 0)
    const isPriced = spends.every(s => s.isPriced)
    return `| ${m} | ${wins} | ${runs} | ${usd(total, isPriced)} | ${runs ? usd(total / runs, isPriced) : '-'} | ${runs ? `${(ms / runs / 1000).toFixed(1)}s` : '-'} | ${errors} | ${cold} |`
  })
  const votes = saved.reduce((n, c) => n + c.votes.length, 0)
  return [
    `${saved.length} comparison${saved.length > 1 ? 's' : ''}, ${votes} vote${votes === 1 ? '' : 's'}. Costs are estimates from list prices.`,
    '',
    '| strategy | votes | runs | est. total | est. per run | avg time | errors | cold skips |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n')
}
