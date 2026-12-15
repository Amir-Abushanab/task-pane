/** @jsxImportSource @opentui/solid */
// task-pane's TUI part for OpenCode v2: the list in the sidebar, and a
// session panel to edit it with the keyboard. Both read the shared session
// file (the server part and the tmux pane write it too); edits go into it
// and the server part hands them to the agent.
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import {
  edit,
  harnessLabel,
  parseOp,
  seen,
  visibleRows,
  type KeyAction,
  type Op,
  type Row,
  type Session,
} from '@task-pane/core'
import { choiceLabel, findMove, handoffChoices, load, sessionToken, update } from '@task-pane/core/node'
import type { PanelInput, Theme, TuiContext } from './host.ts'
import {
  act,
  bar,
  freshPane,
  helpText,
  PANEL,
  panelBindings,
  rowParts,
  settle,
  statusLine,
  windowRows,
  type Pane,
} from './pane.ts'
import { watchSession } from './watch.ts'

const HARNESS = 'opencode'
// OpenTUI's TextAttributes.
const BOLD = 1
const DIM = 2
const STRIKE = 128

type Keys = Readonly<Record<string, readonly string[]>>

const keysOption = (v: unknown): Keys => {
  if (typeof v !== 'object' || v === null) return {}
  const out: Record<string, string[]> = {}
  for (const [k, ks] of Object.entries(v))
    if (Array.isArray(ks)) out[k] = ks.filter((x): x is string => typeof x === 'string')
  return out
}

/** The session's list, kept current from its file. */
function useSession(id: () => string | undefined) {
  const [s, set] = createSignal<Session | null>(null, { equals: false })
  createEffect(() => {
    const sid = id()
    if (!sid) return set(null)
    const stop = watchSession(HARNESS, sid, set)
    onCleanup(stop)
  })
  return [s, set] as const
}

function RowLine(props: { theme: Theme; row: Row; isSel: boolean; isFocused: boolean }) {
  const t = props.theme
  const p = () => rowParts(props.row)
  const markFg = () =>
    p().tone === 'done'
      ? t.text.feedback.success.base
      : p().tone === 'active'
        ? t.text.feedback.warning.base
        : t.text.faint
  const textFg = () => (p().tone === 'done' ? t.text.muted : t.text.base)
  const attrs = () => (p().tone === 'done' ? STRIKE | DIM : 0) | (props.row.isNew || p().tone === 'active' ? BOLD : 0)
  return (
    <text
      wrapMode="none"
      bg={props.isSel ? (props.isFocused ? t.background.selection : t.background.raised.base) : undefined}
    >
      <span fg={t.text.faint}>{p().indent + p().fold}</span>
      <span fg={markFg()}>{p().mark}</span>
      <span fg={textFg()} attributes={attrs()}>
        {props.row.text}
      </span>
      <span fg={t.text.muted}>{p().count}</span>
      {props.row.isNew ? (
        <span fg={t.hue.accent[500]} attributes={BOLD}>
          {' new'}
        </span>
      ) : null}
      {props.row.by === 'user' ? <span fg={t.hue.accent[400]}>{' •'}</span> : null}
    </text>
  )
}

function Header(props: { theme: Theme; session: Session; label: string }) {
  const t = props.theme
  const done = () => props.session.tasks.filter(x => x.status === 'done').length
  const total = () => props.session.tasks.length
  const fresh = () => props.session.tasks.filter(x => x.isNew).length
  return (
    <text wrapMode="none">
      <span fg={t.text.base} attributes={BOLD}>
        {props.label}
      </span>
      <span fg={t.text.muted}>{` ${done()}/${total()} `}</span>
      <span fg={t.text.feedback.success.base}>{bar(done(), total())}</span>
      {fresh() ? <span fg={t.hue.accent[500]} attributes={BOLD}>{` ${fresh()} new`}</span> : null}
      {props.session.hideDone ? <span fg={t.text.faint}>{' · done hidden'}</span> : null}
    </text>
  )
}

function Status(props: { theme: Theme; session: Session }) {
  const t = props.theme
  const st = () => statusLine(props.session)
  return (
    <Show when={st()}>
      <text
        wrapMode="none"
        fg={
          st()?.tone === 'error'
            ? t.text.feedback.error.base
            : st()?.tone === 'warning'
              ? t.text.feedback.warning.base
              : t.text.muted
        }
      >
        {st()?.text ?? ''}
      </text>
    </Show>
  )
}

function Sidebar(props: { ctx: TuiContext; sessionID: string }) {
  const t = props.ctx.theme
  const [s] = useSession(() => props.sessionID)
  const rows = createMemo(() => {
    const x = s()
    return x ? visibleRows(x) : []
  })
  const max = typeof props.ctx.options.sidebarRows === 'number' ? props.ctx.options.sidebarRows : 12
  return (
    <Show when={s() && s()!.tasks.length > 0}>
      <box flexDirection="column" marginTop={1}>
        <Header theme={t} session={s()!} label="Tasks" />
        <For each={rows().slice(0, max)}>{r => <RowLine theme={t} row={r} isSel={false} isFocused={false} />}</For>
        <Show when={rows().length > max}>
          <text fg={t.text.faint} wrapMode="none">
            {`  +${rows().length - max} more · /tasks to open`}
          </text>
        </Show>
        <Status theme={t} session={s()!} />
      </box>
    </Show>
  )
}

function TaskPanel(props: { ctx: TuiContext; panel: PanelInput }) {
  const ctx = props.ctx
  const t = ctx.theme
  const keys = keysOption(ctx.options.keys)
  const help = helpText(keys)
  const [s, setS] = useSession(() => props.panel.sessionID)
  const [pane, setPane] = createSignal<Pane>(freshPane())
  const [busy, setBusy] = createSignal(false)
  let top = 0
  const rows = createMemo(() => {
    const x = s()
    return x ? visibleRows(x) : []
  })
  const sel = createMemo(() => {
    const rs = rows()
    let i = rs.findIndex(r => r.id === pane().selId)
    if (i < 0) i = Math.max(0, Math.min(pane().selIndex, rs.length - 1))
    return { id: rs[i]?.id ?? null, index: i }
  })
  const view = createMemo(() => {
    const room = Math.max(3, (ctx.renderer.height || 24) - 8)
    const w = windowRows(rows(), sel().index, top, room)
    top = w.top
    return w.rows
  })

  // Looking at the panel counts as having seen what the tracker added.
  createEffect(() => {
    const x = s()
    if (props.panel.focused && x?.tasks.some(task => task.isNew)) setS(update(HARNESS, props.panel.sessionID, seen))
  })

  const apply = (op: Op): Session => {
    const next = update(HARNESS, props.panel.sessionID, x => edit(x, op))
    setS(next)
    setPane(settle(next, pane()))
    return next
  }

  const ask = async <T,>(fn: () => Promise<T>): Promise<T> => {
    setBusy(true)
    try {
      return await fn()
    } finally {
      setBusy(false)
      props.panel.focus()
    }
  }

  const run = async (action: KeyAction) => {
    const x = s() ?? load(HARNESS, props.panel.sessionID)
    if (busy()) return
    const r = act(action, x, pane())
    setPane(r.pane)
    const e = r.effect
    if (e.kind === 'op') apply(e.op)
    else if (e.kind === 'edit') {
      const text = await ask(() => ctx.ui.dialog.prompt({ title: 'Edit task', value: e.text }))
      const op = parseOp({ op: 'edit', id: e.id, text })
      if (op) apply(op)
    } else if (e.kind === 'add') {
      const text = await ask(() =>
        ctx.ui.dialog.prompt({
          title: e.asChild ? 'New subtask' : 'New task',
          placeholder: 'What should the agent do?',
        }),
      )
      const op = parseOp({ op: 'add', text, after: e.after, asChild: e.asChild })
      if (!op) return
      const had = new Set((s()?.tasks ?? []).map(task => task.id))
      const next = apply(op)
      const added = next.tasks.find(task => !had.has(task.id))
      if (added) setPane({ selId: added.id, selIndex: pane().selIndex })
    } else if (e.kind === 'clear') {
      const ok = await ask(() =>
        ctx.ui.dialog.confirm({
          title: 'Clear the task list?',
          message: 'Every task goes, and the agent is told.',
          label: { confirm: 'Clear' },
        }),
      )
      if (ok) apply({ op: 'clear' })
    } else if (e.kind === 'copy') {
      const ok = ctx.renderer.copyToClipboardOSC52?.(e.text) ?? false
      ctx.ui.toast.show({
        message: ok ? 'Copied the list as Markdown' : 'This terminal did not take the copy',
        variant: ok ? 'success' : 'warning',
      })
    } else if (e.kind === 'handoff') await handoffPicker(ctx, props.panel.sessionID, ask)
  }

  ctx.keymap.layer(() => ({
    enabled: () => !busy(),
    commands: [
      ...panelBindings(keys).map(b => ({
        id: `task-pane.${b.action}`,
        title: b.what,
        group: 'Tasks',
        bind: b.keys.join(','),
        run: () => void run(b.action),
      })),
      {
        id: 'task-pane.close',
        title: 'close the task panel',
        group: 'Tasks',
        bind: 'escape,q',
        run: () => props.panel.close(),
      },
    ],
  }))

  return (
    <box flexDirection="column" width="100%" height="100%" paddingLeft={1} paddingRight={1}>
      <Show
        when={s()}
        fallback={<text fg={t.text.muted}>No tasks yet. The tracker adds them as the agent works.</text>}
      >
        <Header theme={t} session={s()!} label={props.panel.focused ? 'TASKS' : 'Tasks'} />
      </Show>
      <box flexDirection="column" flexGrow={1} marginTop={1}>
        <Show
          when={rows().length > 0}
          fallback={<text fg={t.text.muted}>Nothing on the list. Press a to add a task.</text>}
        >
          <For each={view()}>
            {r => <RowLine theme={t} row={r} isSel={r.id === sel().id} isFocused={props.panel.focused} />}
          </For>
        </Show>
      </box>
      <Show when={s()}>
        <Status theme={t} session={s()!} />
      </Show>
      <text fg={t.text.faint} wrapMode="word">
        {help}
      </text>
    </box>
  )
}

/**
 * H: a list with open work goes to another agent in this folder; an empty or
 * finished one takes a list over. The server's `/task-pane take|give` does
 * the move, so the summary comes from the tracker's model.
 */
async function handoffPicker(ctx: TuiContext, sid: string, wrap: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()) {
  const say = (message: string, variant: 'info' | 'success' | 'warning' | 'error' = 'info') =>
    ctx.ui.toast.show({ title: 'Tasks', message, variant })
  const c = handoffChoices({ harness: HARNESS, session: sid }, load(HARNESS, sid).cwd)
  const isTake = c.mode === 'take'
  if (!c.options.length)
    return say(
      isTake
        ? 'No unfinished list in this folder to take over'
        : 'No other agent in this folder yet: start one here first',
      'warning',
    )
  const picked = await wrap(() =>
    ctx.ui.dialog.prompt({
      title: isTake ? 'Take over a list' : 'Give this list to',
      description: c.options.map((o, i) => `${i + 1}  ${choiceLabel(o)}`).join('\n'),
      placeholder: 'Number',
      value: '1',
    }),
  )
  const n = Number(picked?.trim())
  const choice = Number.isInteger(n) && n >= 1 ? c.options[n - 1] : undefined
  if (!choice) return
  await moveList(ctx, sid, isTake ? 'take' : 'give', sessionToken(choice), say)
}

/** Runs `/task-pane take|give` on the server (it has the tracker's model for the summary). */
async function moveList(
  ctx: TuiContext,
  sid: string,
  verb: 'take' | 'give',
  typed: string | undefined,
  say: (m: string, v?: 'info' | 'success' | 'warning' | 'error') => void,
) {
  const f = findMove({ harness: HARNESS, session: sid, cwd: load(HARNESS, sid).cwd }, verb, typed)
  if ('text' in f) return say(f.text, 'warning')
  say('Writing a short summary…')
  try {
    await ctx.client.session.command({ sessionID: sid, name: 'task-pane', text: `${verb} ${sessionToken(f.other)}` })
    const who = harnessLabel(f.other.harness)
    say(
      verb === 'take'
        ? `Took over ${who}'s list. The agent will see it at its next step.`
        : `Gave the list to ${who}. It will see it at its next step.`,
      'success',
    )
  } catch (e) {
    say(`That failed: ${String(e)}`, 'error')
  }
}

/** `/tasks [show|sync|clear|hide-done|send|copy|close|take [agent]|give [agent]]` and the palette entry. */
async function slash(ctx: TuiContext, input: string | undefined) {
  const route = ctx.ui.router.current()
  const sid = route.type === 'session' ? route.sessionID : undefined
  if (!sid) return ctx.ui.toast.show({ message: 'Open a session to see its tasks', variant: 'info' })
  const verb = (input ?? '').trim().split(/\s+/)[0]?.toLowerCase() || 'show'
  const say = (message: string, variant: 'info' | 'success' | 'warning' | 'error' = 'info') =>
    ctx.ui.toast.show({ title: 'Tasks', message, variant })
  if (verb === 'show' || verb === 'open') {
    if (!ctx.ui.panel.open(PANEL)) say('Open a session to see its tasks')
  } else if (verb === 'close' || verb === 'hide') ctx.ui.panel.close()
  else if (verb === 'sync') {
    say('Asking the tracker…')
    try {
      await ctx.client.session.command({ sessionID: sid, name: 'task-pane', text: 'sync' })
      const s = load(HARNESS, sid)
      if (s.tracker.lastError) say(s.tracker.lastError, 'error')
      else say(`${s.tasks.filter(x => x.status === 'done').length}/${s.tasks.length} done`, 'success')
    } catch (e) {
      say(`sync failed: ${String(e)}`, 'error')
    }
  } else if (verb === 'clear') {
    const ok = await ctx.ui.dialog.confirm({
      title: 'Clear the task list?',
      message: 'Every task goes, and the agent is told.',
      label: { confirm: 'Clear' },
    })
    if (ok) update(HARNESS, sid, s => edit(s, { op: 'clear' }))
  } else if (verb === 'hide-done') update(HARNESS, sid, s => edit(s, { op: 'hideDone' }))
  else if (verb === 'send') {
    const s = update(HARNESS, sid, x => edit(x, { op: 'send' }))
    say(s.pending.length ? 'Sending your edits now' : 'No edits to send')
  } else if (verb === 'take' || verb === 'give') {
    const arg = (input ?? '').trim().split(/\s+/)[1]
    // No agent named: pick one, as H does.
    if (!arg) await handoffPicker(ctx, sid)
    else await moveList(ctx, sid, verb, arg, say)
  } else if (verb === 'copy') {
    const ok =
      ctx.renderer.copyToClipboardOSC52?.(
        load(HARNESS, sid)
          .tasks.map(x => x.text)
          .join('\n'),
      ) ?? false
    say(ok ? 'Copied' : 'This terminal did not take the copy', ok ? 'success' : 'warning')
  } else say('Usage: /tasks [show|sync|clear|hide-done|send|copy|close|take [agent]|give [agent]]', 'warning')
}

export function setup(ctx: TuiContext) {
  const offs = [
    ctx.ui.slot({ append: 'sidebar.content', render: i => <Sidebar ctx={ctx} sessionID={i.sessionID} /> }),
    ctx.ui.slot({
      append: 'session.panel',
      render: panel => (
        <Show when={panel.name === PANEL}>
          <TaskPanel ctx={ctx} panel={panel} />
        </Show>
      ),
    }),
  ]
  ctx.keymap.layer(() => ({
    mode: 'global',
    commands: [
      {
        id: 'task-pane.open',
        title: 'Tasks: open the task panel',
        description: 'The agent’s task list, to reorder, nest, check off, edit, add and delete',
        group: 'Tasks',
        palette: true,
        bind: typeof ctx.options.openKey === 'string' ? ctx.options.openKey : '<leader>k',
        slash: { name: 'tasks', arguments: true },
        run: input => slash(ctx, input),
      },
    ],
  }))
  return () => {
    for (const off of offs) off()
  }
}

export default { id: 'task-pane', setup }
