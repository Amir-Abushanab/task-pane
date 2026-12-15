#!/usr/bin/env node
// task-pane for Antigravity. Subcommands:
//   hook                  a hook event: payload JSON on stdin, response JSON on stdout
//   mcp                   the stdio MCP server with the side-pane view
//   track <session> [--transcript <path>] [--turn-end]   one tracker run (the hooks start it)
//   build-plugin [--out <dir>]   write the plugin folder (default ~/.task-pane/antigravity/plugin/task-pane)
import * as path from 'node:path'
import { fillSummary } from '@task-pane/core/node'
import { pickAsk } from './ask.ts'
import { HARNESS, handleHook, type HookPayload } from './hook.ts'
import { serve } from './mcp.ts'
import { buildPlugin, defaultPluginDir } from './plugin.ts'
import { runTracker, spawnTracker } from './track.ts'

const [cmd, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const i = rest.indexOf(name)
  return i >= 0 ? rest[i + 1] : undefined
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function hook() {
  let out = {}
  try {
    const payload = JSON.parse((await readStdin()) || '{}') as HookPayload
    out = handleHook(payload, { spawnTracker: r => spawnTracker(r) })
  } catch (e) {
    process.stderr.write(`task-pane: ${(e as Error).message}\n`)
  }
  // Fail open: always exit 0 with a JSON object.
  process.stdout.write(`${JSON.stringify(out)}\n`)
}

switch (cmd) {
  case 'hook':
    await hook()
    break
  case 'mcp':
    serve()
    break
  case 'track': {
    const session = rest[0]
    if (!session) throw new Error('track: which session?')
    const { ask } = pickAsk()
    if (rest.includes('--summary')) {
      await fillSummary({ harness: HARNESS, session }, ask)
      break
    }
    await runTracker(
      { session, transcriptPath: flag('--transcript') ?? null, isTurnEnd: rest.includes('--turn-end') },
      ask,
    )
    break
  }
  case 'build-plugin': {
    const out = path.resolve(flag('--out') ?? defaultPluginDir())
    buildPlugin(out)
    console.log(out)
    break
  }
  default:
    console.error('usage: task-pane-agy hook | mcp | track <session> | build-plugin [--out <dir>]')
    process.exitCode = 2
}
