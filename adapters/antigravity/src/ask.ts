// Which model the tracker asks. Default: the person's own Antigravity login,
// through `agy -p` in a throwaway workspace, with the conversation deleted after.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Ask } from '@task-pane/core'
import { anthropicAsk, commandAsk, home } from '@task-pane/core/node'

/** Set in the tracker's environment: our hooks see it and do nothing (no recursion). */
export const TRACKER_ENV = 'TASK_PANE_TRACKER'

/** The cheapest entry of `agy models` on 2026-12-15; override with TASK_PANE_AGY_MODEL. */
export const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen-low'

export type AgyOptions = {
  bin?: string
  model?: string
  effort?: string
  timeoutMs?: number
  /** Delete the tracker's conversation afterwards so it does not clutter the person's list. */
  isCleanup?: boolean
  /** Where the CLI keeps conversations (for removing the brain folder). */
  appDataDir?: string
}

export type AgyJson = {
  conversation_id?: string
  status?: string
  response?: string
  error?: string
  usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const trackerWorkspace = () => path.join(home(), 'antigravity', 'tracker-workspace')

/** The argv for one tracker question. */
export function agyArgs(prompt: string, o: { model: string; effort: string; timeoutMs: number }): string[] {
  return [
    '--print',
    prompt,
    '--output-format',
    'json',
    '--model',
    o.model,
    '--effort',
    o.effort,
    '--print-timeout',
    `${Math.round(o.timeoutMs / 1000)}s`,
    '--disable-slash-commands',
  ]
}

/** Reads `agy -p --output-format json` output (one JSON object; tolerate log lines around it). */
export function parseAgyJson(stdout: string): AgyJson | null {
  const t = stdout.trim()
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s) as unknown
      return typeof v === 'object' && v !== null ? (v as AgyJson) : null
    } catch {
      return null
    }
  }
  const whole = tryParse(t)
  if (whole) return whole
  for (const line of t.split('\n').reverse()) {
    const v = line.trim().startsWith('{') ? tryParse(line.trim()) : null
    if (v) return v
  }
  return null
}

function run(bin: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const p = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, [TRACKER_ENV]: '1' },
      signal,
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs)
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => {
      clearTimeout(timer)
      reject(e)
    })
    p.on('close', code => {
      clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}

/** Removes the tracker's own conversation: from `agy conversations`, and its brain folder. */
export async function forgetConversation(bin: string, id: string, appDataDir: string) {
  if (!UUID.test(id)) return
  try {
    await run(bin, ['conversations', 'clean', '--yes', id], os.tmpdir(), 15_000)
  } catch {
    // Best effort.
  }
  const brain = path.join(appDataDir, 'brain', id)
  if (path.dirname(brain) === path.join(appDataDir, 'brain')) fs.rmSync(brain, { recursive: true, force: true })
}

export function agyAsk(o: AgyOptions = {}): Ask {
  const bin = o.bin ?? process.env.TASK_PANE_AGY_BIN ?? 'agy'
  const model = o.model ?? process.env.TASK_PANE_AGY_MODEL ?? DEFAULT_AGY_MODEL
  const effort = o.effort ?? process.env.TASK_PANE_AGY_EFFORT ?? 'low'
  const timeoutMs = o.timeoutMs ?? 90_000
  const isCleanup = o.isCleanup ?? process.env.TASK_PANE_AGY_KEEP !== '1'
  const appDataDir = o.appDataDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli')
  return async (prompt, signal) => {
    const cwd = trackerWorkspace()
    fs.mkdirSync(cwd, { recursive: true })
    const header =
      '[task-pane tracker: a side question, not a coding task. Use no tools and read no files. Reply with the JSON object only.]\n\n'
    const r = await run(bin, agyArgs(header + prompt, { model, effort, timeoutMs }), cwd, timeoutMs + 10_000, signal)
    const j = parseAgyJson(r.out)
    if (j?.conversation_id && isCleanup) await forgetConversation(bin, j.conversation_id, appDataDir)
    if (!j) throw new Error(`agy exited ${r.code} without JSON: ${(r.err || r.out).trim().slice(-300)}`)
    if (j.status && j.status !== 'SUCCESS' && j.status !== 'OK' && !j.response)
      throw new Error(`agy: ${j.error || j.status}`.slice(0, 300))
    return {
      text: j.response ?? '',
      inTokens: j.usage?.input_tokens ?? 0,
      outTokens: (j.usage?.output_tokens ?? 0) + (j.usage?.thinking_tokens ?? 0),
      model,
    }
  }
}

/** TASK_PANE_ASK_CMD wins, then TASK_PANE_ASK=anthropic|agy; default agy. */
export function pickAsk(env: NodeJS.ProcessEnv = process.env): { ask: Ask; name: string } {
  if (env.TASK_PANE_ASK_CMD) return { ask: commandAsk(env.TASK_PANE_ASK_CMD), name: 'command' }
  if (env.TASK_PANE_ASK === 'anthropic') return { ask: anthropicAsk(), name: 'anthropic' }
  return { ask: agyAsk(), name: 'agy' }
}
