// task-pane for pi. Load with `pi -e /path/to/adapters/pi` or install as a pi package.
//
// A cheap side model infers the agent's task list from the conversation; the
// main agent makes no tool calls for it. The list shows in an overlay on the
// right and in the shared tmux pane (`task-pane watch`). Your edits reach the
// agent as one note at its next step.
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { KeyId } from '@earendil-works/pi-tui'
import { Controller, type CtxLike, type Options } from './controller.ts'
import { PaneUi } from './pane.ts'

export { Controller } from './controller.ts'
export { PaneUi, TaskPane } from './pane.ts'

const DEFAULT_KEY = 'alt+t'
const SUBCOMMANDS = ['show', 'hide', 'focus', 'sync', 'clear', 'status', 'take', 'give'] as const

/** Builds the extension; the default export uses defaults and the environment. */
export function taskPane(opt: Options & { key?: string } = {}) {
  return function (pi: ExtensionAPI) {
    const c = new Controller(pi, { model: process.env.TASK_PANE_PI_MODEL || undefined, ...opt })
    const ui = new PaneUi(c)
    const asCtx = (ctx: ExtensionContext) => ctx as unknown as CtxLike

    pi.registerFlag('task-pane-model', {
      description:
        'task-pane: model for the side tracker, as provider/id (default: a cheap model of the current provider)',
      type: 'string',
    })

    pi.on('session_start', (_e, ctx) => {
      const flag = pi.getFlag('task-pane-model')
      if (typeof flag === 'string') c.setModel(flag)
      c.start(asCtx(ctx), pi.getSessionName())
      ui.attach(ctx)
    })
    pi.on('session_shutdown', (_e, ctx) => {
      ui.detach(ctx)
      c.stop()
    })
    pi.on('session_info_changed', (e, ctx) => {
      c.bind(asCtx(ctx))
      c.setTitle(e.name)
    })
    pi.on('session_before_tree', (_e, ctx) => {
      c.bind(asCtx(ctx))
      c.flushSnapshot()
    })
    pi.on('session_tree', (_e, ctx) => c.onTree(asCtx(ctx)))

    pi.on('before_agent_start', (e, ctx) => {
      c.bind(asCtx(ctx))
      const message = c.onPrompt(e.messageType === 'user' ? e.prompt : undefined, e.messageType === 'user')
      return message ? { message } : undefined
    })
    pi.on('message_end', (e, ctx) => {
      c.bind(asCtx(ctx))
      c.onMessage(e.message)
    })
    pi.on('tool_execution_end', (e, ctx) => {
      if (e.parentToolCallId) return
      c.bind(asCtx(ctx))
      c.onTool()
    })
    pi.on('turn_end', (e, ctx) => {
      c.bind(asCtx(ctx))
      return c.onBoundary(e, e.toolResults.length > 0) as never
    })
    pi.on('agent_before_settle', (e, ctx) => {
      c.bind(asCtx(ctx))
      return c.onBoundary(e, false) as never
    })
    pi.on('agent_settled', (_e, ctx) => {
      c.bind(asCtx(ctx))
      c.onSettled()
    })

    const key = (opt.key ?? process.env.TASK_PANE_PI_KEY ?? DEFAULT_KEY) as KeyId
    pi.registerShortcut(key, {
      description: 'task-pane: focus the task list (esc to leave)',
      handler: ctx => {
        if (!ui.toggleFocus() && ctx.hasUI)
          ctx.ui.notify('task-pane: the list needs the interactive terminal', 'warning')
      },
    })

    pi.registerCommand('tasks', {
      description: 'task-pane: show or hide the task list; /tasks focus|sync|clear|status|take [agent]|give [agent]',
      getArgumentCompletions: prefix => {
        const items = SUBCOMMANDS.filter(s => s.startsWith(prefix.trim())).map(s => ({ value: s, label: s }))
        return items.length ? items : null
      },
      handler: async (args, ctx) => {
        c.bind(asCtx(ctx))
        const sub = args.trim().split(/\s+/)[0] ?? ''
        const say = (m: string, level: 'info' | 'warning' = 'info') => (ctx.hasUI ? ctx.ui.notify(m, level) : undefined)
        switch (sub) {
          case '':
            ui.setShown(!c.shown)
            return say(c.shown ? 'task list shown' : 'task list hidden (/tasks to show)')
          case 'show':
          case 'hide':
            ui.setShown(sub === 'show')
            return
          case 'focus':
            if (!ui.focus()) say('the task list needs the interactive terminal', 'warning')
            return
          case 'sync':
            c.syncNow()
            return say('task list: syncing')
          case 'take':
          case 'give': {
            const agent = args.trim().split(/\s+/)[1]
            const m = agent ? await c.move(sub, agent) : await c.pickMove()
            if (m) say(m)
            return
          }
          case 'clear':
            if (!c.s.tasks.length) return say('the list is already empty')
            if (ctx.hasUI && !(await ctx.ui.confirm('Clear the task list?', 'The agent is told you cleared it.')))
              return
            c.apply({ op: 'clear' })
            return
          case 'status': {
            const m = c.trackerModel()
            const t = c.s.tracker
            return say(
              [
                `tracker: ${m ? `${m.provider}/${m.id}` : 'no model'} · ${t.runs} runs · ${t.inTokens} in / ${t.outTokens} out tokens`,
                t.lastError ? `last error: ${t.lastError}` : null,
                `shortcut: ${key} · session ${c.id ?? '-'}`,
              ]
                .filter(Boolean)
                .join('\n'),
            )
          }
          default:
            return say(`/tasks ${SUBCOMMANDS.join('|')}`, 'warning')
        }
      },
    })
  }
}

export default taskPane()
