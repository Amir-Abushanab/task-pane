// Which model the tracker asks. By default the person's own Codex login, through a
// throwaway `codex exec` run that leaves no session behind and runs no hooks.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Ask } from '@task-pane/core'
import { anthropicAsk, commandAsk } from '@task-pane/core/node'
import { GUARD_ENV } from './state.ts'

const DEFAULT_CODEX_MODEL = 'gpt-6-luna'

const INSTRUCTIONS = path.join(import.meta.dirname, '..', 'tracker-instructions.md')

/**
 * Turns off what a one-shot JSON answer does not need, so the run starts fast
 * and the prompt stays small. Unknown flags make `codex exec` fail, so a newer
 * Codex that drops one falls back to the shorter sets below.
 */
const LEAN = [
  '--ignore-user-config',
  '--ignore-rules',
  '-c',
  'project_doc_max_bytes=0',
  '-c',
  'web_search="disabled"',
  '-c',
  'approval_policy="never"',
  '--disable',
  'hooks',
  '--disable',
  'plugins',
  '--disable',
  'apps',
  '--disable',
  'browser_use',
  '--disable',
  'computer_use',
  '--disable',
  'shell_tool',
  '--disable',
  'unified_exec',
  '--disable',
  'image_generation',
  '--disable',
  'goals',
  '--disable',
  'multi_agent',
  '--disable',
  'sleep_tool',
  '--disable',
  'tool_suggest',
  '--disable',
  'view_image',
  '--disable',
  'shell_snapshot',
]
const SAFE = ['--ignore-user-config', '--disable', 'hooks']
const FLAG_SETS = [LEAN, SAFE, []]

export function codexBin(env = process.env): string {
  if (env.TASK_PANE_CODEX_BIN) return env.TASK_PANE_CODEX_BIN
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, 'codex')
    if (dir && fs.existsSync(p)) return p
  }
  const local = path.join(os.homedir(), '.local', 'bin', 'codex')
  return fs.existsSync(local) ? local : 'codex'
}

export function codexArgs(model: string, effort: string, workdir: string, flags: readonly string[]): string[] {
  const out = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '-s',
    'read-only',
    '-m',
    model,
    '-c',
    `model_reasoning_effort="${effort}"`,
  ]
  if (fs.existsSync(INSTRUCTIONS)) out.push('-c', `model_instructions_file=${JSON.stringify(INSTRUCTIONS)}`)
  return [...out, ...flags, '-C', workdir, '--json', '-']
}

/** The final agent message and token use from `codex exec --json` output. */
export function parseExecJson(stdout: string): { text: string; inTokens: number; outTokens: number } | null {
  let text: string | null = null
  let inTokens = 0
  let outTokens = 0
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue
    let o: {
      type?: string
      item?: { type?: string; text?: string }
      usage?: { input_tokens?: number; output_tokens?: number }
    }
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type === 'item.completed' && o.item?.type === 'agent_message' && typeof o.item.text === 'string')
      text = o.item.text
    if (o.type === 'turn.completed' && o.usage) {
      inTokens += o.usage.input_tokens ?? 0
      outTokens += o.usage.output_tokens ?? 0
    }
  }
  return text === null ? null : { text, inTokens, outTokens }
}

type Run = { code: number | null; stdout: string; stderr: string }

function run(
  bin: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env, signal })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs)
    p.stdout.on('data', d => (stdout += d))
    p.stderr.on('data', d => (stderr += d))
    p.on('error', e => {
      clearTimeout(timer)
      reject(e)
    })
    p.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    p.stdin.on('error', () => {})
    p.stdin.end(input)
  })
}

const isFlagError = (stderr: string) =>
  /unknown feature flag|unknown configuration field|unexpected argument|unrecognized/i.test(stderr)

function codexAsk(opt: { model?: string; effort?: string; timeoutMs?: number; bin?: string } = {}): Ask {
  const model = opt.model ?? DEFAULT_CODEX_MODEL
  const effort = opt.effort ?? 'low'
  return async (prompt, signal) => {
    // An empty folder: nothing to read, no project config or AGENTS.md to load.
    const workdir = path.join(os.tmpdir(), 'task-pane-codex-exec')
    fs.mkdirSync(workdir, { recursive: true })
    const env = { ...process.env, [GUARD_ENV]: '1' }
    const bin = opt.bin ?? codexBin()
    let last: Run | null = null
    for (const flags of FLAG_SETS) {
      last = await run(bin, codexArgs(model, effort, workdir, flags), prompt, env, opt.timeoutMs ?? 120_000, signal)
      if (last.code === 0) {
        const r = parseExecJson(last.stdout)
        if (!r) throw new Error('codex exec gave no answer')
        return { ...r, model: `codex:${model}` }
      }
      if (!isFlagError(last.stderr)) break
    }
    const tail = (last?.stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(-300)
    throw new Error(`codex exec exited ${last?.code}: ${tail}`)
  }
}

/** TASK_PANE_ASK_CMD wins, then TASK_PANE_ASK=anthropic, else the Codex login. */
export function pickAsk(env = process.env): Ask {
  if (env.TASK_PANE_ASK_CMD) return commandAsk(env.TASK_PANE_ASK_CMD, { model: 'command' })
  if (env.TASK_PANE_ASK === 'anthropic') return anthropicAsk()
  return codexAsk({ model: env.TASK_PANE_CODEX_MODEL || undefined, effort: env.TASK_PANE_CODEX_EFFORT || undefined })
}
