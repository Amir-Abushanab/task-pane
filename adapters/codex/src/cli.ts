#!/usr/bin/env node
// task-pane-codex: writes the Codex plugin (and a one-plugin marketplace to
// install it from), or runs the tracker by hand.
//
//   node src/cli.ts install [--dir <path>] [--apply]
//   node src/cli.ts track <session-id>
//   node src/cli.ts status [<session-id>]
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { summary, toMarkdown } from '@task-pane/core'
import { home, listSessions, load } from '@task-pane/core/node'
import { codexBin } from './ask.ts'
import { HARNESS } from './state.ts'
import { runTracker } from './tracker.ts'

const SRC = import.meta.dirname
// .ts in the repo, .js in the npm package.
const EXT = path.extname(import.meta.filename)
const PKG = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'package.json'), 'utf8')) as { version: string }

export const PLUGIN = 'task-pane'
export const MARKETPLACE = 'task-pane'

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** The hook events task-pane listens to. PreToolUse is left out: PostToolUse hands notes over just as soon. */
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'] as const

export function pluginFiles(opt: { node?: string; src?: string; version?: string } = {}): Record<string, unknown> {
  const node = opt.node ?? process.execPath
  const src = opt.src ?? SRC
  const command = `${sq(node)} --no-warnings ${sq(path.join(src, `hook${EXT}`))}`
  const hooks: Record<string, unknown[]> = {}
  // Codex caps SessionEnd hooks at 3 s.
  for (const e of HOOK_EVENTS)
    hooks[e] = [{ hooks: [{ type: 'command', command, timeout: e === 'SessionEnd' ? 3 : 10 }] }]
  return {
    '.agents/plugins/marketplace.json': {
      name: MARKETPLACE,
      interface: { displayName: 'task-pane' },
      plugins: [
        {
          name: PLUGIN,
          source: { source: 'local', path: `./plugins/${PLUGIN}` },
          policy: { installation: 'AVAILABLE', authentication: 'ON_USE' },
          category: 'Productivity',
        },
      ],
    },
    [`plugins/${PLUGIN}/.codex-plugin/plugin.json`]: {
      name: PLUGIN,
      version: opt.version ?? PKG.version,
      description:
        'Keeps a task list of what the agent is doing, inferred by a cheap side model, in a tmux pane you can edit. Your edits reach the agent as one short note.',
      hooks: './hooks.json',
      mcpServers: './.mcp.json',
      interface: {
        displayName: 'task-pane',
        shortDescription: 'An editable task list beside the agent',
        category: 'Productivity',
      },
    },
    [`plugins/${PLUGIN}/hooks.json`]: { hooks },
    [`plugins/${PLUGIN}/.mcp.json`]: {
      mcpServers: {
        task_pane: {
          command: node,
          args: ['--no-warnings', path.join(src, `statusline${EXT}`)],
          // MCP servers get a trimmed environment: pass on where the session files live.
          env_vars: ['TASK_PANE_HOME', 'HOME'],
          startup_timeout_sec: 10,
        },
      },
    },
  }
}

export function writePlugin(dir: string, files = pluginFiles()) {
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`)
  }
}

function install(args: string[]) {
  const i = args.indexOf('--dir')
  const dir = path.resolve(i >= 0 && args[i + 1] ? args[i + 1]! : path.join(home(), 'codex-marketplace'))
  writePlugin(dir)
  const steps = [
    ['plugin', 'marketplace', 'add', dir],
    ['plugin', 'add', `${PLUGIN}@${MARKETPLACE}`],
  ]
  console.log(`Wrote the task-pane Codex plugin to ${dir}`)
  if (args.includes('--apply')) {
    const bin = codexBin()
    for (const s of steps) {
      console.log(`$ codex ${s.join(' ')}`)
      const r = spawnSync(bin, s, { stdio: 'inherit' })
      if (r.status !== 0) {
        console.error(
          `codex ${s.slice(0, 2).join(' ')} failed (exit ${r.status}); if the marketplace is already added, run the next step yourself.`,
        )
        if (s[1] !== 'marketplace') process.exit(1)
      }
    }
  } else {
    console.log('\nInstall it into Codex:')
    for (const s of steps) console.log(`  codex ${s.join(' ')}`)
  }
  console.log(`
Then, once, in an interactive \`codex\`:
  /hooks       review and trust the five task-pane hooks (they don't run until trusted)
  /experimental  turn on "Custom status line", restart codex, then
  /statusline  choose a status line provider -> task-pane

Show the editable list in a tmux or Rex split: task-pane open --harness codex`)
}

function status(args: string[]) {
  const id = args[0] ?? listSessions().find(s => s.harness === HARNESS)?.session
  if (!id) {
    console.log('No Codex sessions yet.')
    return
  }
  const s = load(HARNESS, id)
  const sum = summary(s)
  console.log(`${HARNESS} ${id}${s.cwd ? ` (${s.cwd})` : ''}: ${sum.done}/${sum.total} done`)
  console.log(toMarkdown(s.tasks) || '(no tasks)')
  if (s.pending.length) console.log(`\n${s.pending.length} edit(s) queued for the agent`)
  const t = s.tracker
  console.log(
    `\ntracker: ${t.runs} runs, ${t.inTokens} in / ${t.outTokens} out tokens${t.model ? `, ${t.model}` : ''}${t.lastError ? `, last error: ${t.lastError}` : ''}`,
  )
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  if (cmd === 'install') install(args)
  else if (cmd === 'track' && args[0]) await runTracker(args[0])
  else if (cmd === 'status') status(args)
  else {
    console.log('usage: task-pane-codex install [--dir <path>] [--apply] | track <session-id> | status [<session-id>]')
    process.exitCode = cmd ? 2 : 0
  }
}

if (process.argv[1] === import.meta.filename) await main()
