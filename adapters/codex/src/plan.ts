// Codex's own plan tool (`update_plan`, off unless `[tools.update_plan] enabled`):
// when the agent writes a plan, its steps go straight onto the list, no model call.
import type { Status, SyncAnswer, Task } from '@task-pane/core'

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

const STATUS: Record<string, Status> = {
  pending: 'pending',
  in_progress: 'active',
  inprogress: 'active',
  active: 'active',
  completed: 'done',
  complete: 'done',
  done: 'done',
}

type Step = { step: string; status: Status }

/** The steps of an `update_plan` call's input, which may arrive as a JSON string. */
export function planSteps(input: unknown): Step[] | null {
  let v = input
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  if (typeof v !== 'object' || v === null) return null
  const plan = (v as { plan?: unknown }).plan
  if (!Array.isArray(plan)) return null
  const out: Step[] = []
  for (const x of plan) {
    if (typeof x !== 'object' || x === null) continue
    const r = x as Record<string, unknown>
    const step = typeof r.step === 'string' ? r.step.trim() : ''
    if (!step) continue
    out.push({ step, status: STATUS[String(r.status ?? '').toLowerCase()] ?? 'pending' })
  }
  return out
}

export const isPlanTool = (name: string | undefined) =>
  name === 'update_plan' || name?.endsWith('__update_plan') === true

/**
 * The plan as a tracker answer: steps already on the list get their status,
 * new ones are added. Nothing is removed: the person may have kept a step the
 * agent dropped.
 */
export function planToSync(tasks: readonly Task[], steps: readonly Step[]): SyncAnswer {
  const add: SyncAnswer['add'] = []
  const status: Record<string, Status> = {}
  for (const s of steps) {
    const hit = tasks.find(t => norm(t.text) === norm(s.step))
    if (hit) {
      if (hit.status !== s.status) status[hit.id] = s.status
    } else add.push({ text: s.step.replace(/\s+/g, ' ').slice(0, 120), parent: null, status: s.status })
  }
  return { add, status, remove: [] }
}
