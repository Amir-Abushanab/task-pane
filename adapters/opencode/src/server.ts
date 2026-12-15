// task-pane's server part for OpenCode v2: watches the session, runs the
// tracker on a cheap model, keeps the list in the shared session file and
// hands the person's edits to the agent. Loaded by OpenCode (on Bun) as the
// package's "." export.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { commandAsk, home } from '@task-pane/core/node'
import { createAdapter, HARNESS } from './adapter.ts'
import { EVENT_TYPES, type ServerContext } from './host.ts'
import { toolEvent } from './map.ts'
import { parseRef } from './model.ts'

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

function logger() {
  const file = path.join(home(), 'logs', 'opencode.log')
  return (msg: string) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 1_000_000) fs.renameSync(file, `${file}.1`)
      fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`)
    } catch {
      // Logging never breaks the plugin.
    }
  }
}

export async function setup(ctx: ServerContext) {
  const o = ctx.options ?? {}
  const log = logger()
  const command = typeof o.command === 'string' ? o.command : process.env.TASK_PANE_OPENCODE_COMMAND
  const adapter = createAdapter(
    {
      synthetic: i => ctx.session.synthetic(i),
      generate: i => ctx.experimental.generate.text(i),
      models: async () => (await ctx.model.list()).data,
      defaultModel: async () => {
        const d = (await ctx.model.default()).data
        return d ? { providerID: d.providerID, id: d.id } : null
      },
      session: id => ctx.session.get({ sessionID: id }),
      context: id => ctx.session.context({ sessionID: id }),
      log,
    },
    {
      harness: HARNESS,
      cwd: ctx.location.directory,
      model: parseRef(o.model ?? process.env.TASK_PANE_OPENCODE_MODEL),
      ask: command ? commandAsk(command) : null,
      every: num(o.every),
      gapMs: num(o.gapMs),
      debounceMs: num(o.debounceMs),
      pollMs: num(o.pollMs),
      askTimeoutMs: num(o.askTimeoutMs),
    },
  )
  const regs = [
    await ctx.session.hook('prompt', e => adapter.prompt(e.sessionID, e.prompt.text)),
    await ctx.tool.hook('execute.after', e => adapter.tool(e.sessionID, toolEvent(e))),
    await ctx.command.transform(editor =>
      editor.add({
        // Not "tasks": the TUI part owns /tasks, and both would show in the prompt's completion.
        name: 'task-pane',
        description: 'task-pane: sync | clear | show | hide-done | send (in the TUI, use /tasks)',
        execute: async ({ sessionID, prompt }) => {
          log(`/task-pane ${prompt.text} → ${(await adapter.command(sessionID, prompt.text)).split('\n')[0]}`)
        },
      }),
    ),
  ]
  const abort = new AbortController()
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({ types: EVENT_TYPES, signal: abort.signal })) {
        const sid = ev.data.sessionID
        try {
          if (ev.type === 'session.execution.started') await adapter.started(sid)
          else if (ev.type === 'session.text.ended') await adapter.text(sid, ev.data.text)
          else if (ev.type === 'session.renamed') await adapter.renamed(sid, ev.data.title)
          else await adapter.ended(sid)
        } catch (e) {
          log(`${ev.type}: ${String(e)}`)
        }
      }
    } catch (e) {
      if (!abort.signal.aborted) log(`event stream: ${String(e)}`)
    }
  })()
  adapter.start()
  log(`loaded in OpenCode ${ctx.app?.version ?? '?'} at ${ctx.location.directory}`)
  return async () => {
    log('unloading')
    abort.abort()
    adapter.stop()
    // `opencode run` shuts down right after the turn: let the last tracker call land.
    await Promise.race([adapter.settle(), new Promise(r => setTimeout(r, 15_000))])
    await Promise.allSettled(regs.map(r => r.dispose()))
  }
}

export default { id: 'task-pane', setup }
