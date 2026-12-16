#!/usr/bin/env node
// task-pane: the shared terminal pane. `watch` shows and edits a session's list;
// `open` puts it in a tmux or Rex split; `list` and `status` print for scripts.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  edit,
  harnessLabel,
  keyMap,
  keyMatches,
  seen,
  summary,
  toMarkdown,
  type KeyAction,
  type Op,
  type Session,
} from '@task-pane/core'
import {
  agentName,
  choiceLabel,
  defaultAsk,
  giveList,
  giveTargets,
  handoffChoices,
  home,
  listSessions,
  takeable,
  takeList,
  load,
  sessionPath,
  update,
  type SessionInfo,
} from '@task-pane/core/node'
import { decode, editLine, pasteLine, type Press } from './keys.ts'
import { render, type View } from './view.ts'

type Args = {
  cmd: string
  agent?: string
  harness?: string
  session?: string
  to?: string
  cwd: string
  isAll: boolean
  size: string
  isJson: boolean
  isNoSummary: boolean
}

function parseArgs(argv: string[]): Args {
  const a: Args = { cmd: 'watch', cwd: process.cwd(), isAll: false, size: '38%', isJson: false, isNoSummary: false }
  const rest = [...argv]
  if (rest[0] && !rest[0].startsWith('-')) a.cmd = rest.shift() ?? 'watch'
  while (rest.length) {
    const f = rest.shift() ?? ''
    const val = () => rest.shift() ?? ''
    if (f === '--harness' || f === '-H') a.harness = val()
    else if (f === '--session' || f === '-s') a.session = val()
    else if (f === '--cwd' || f === '-C') a.cwd = path.resolve(val())
    else if (f === '--all' || f === '-a') a.isAll = true
    else if (f === '--size') a.size = val()
    else if (f === '--json') a.isJson = true
    else if (f === '--to' || f === '-t') a.to = val()
    else if (f === '--no-summary') a.isNoSummary = true
    else if (f === '--help' || f === '-h') a.cmd = 'help'
    else if (!f.startsWith('-') && a.agent === undefined) a.agent = f
  }
  return a
}

const isUnder = (a: string, b: string) => a === b || a.startsWith(`${b}${path.sep}`)

/** The session to show: the one named, else the newest for this folder, else (with --all) the newest. */
export function pick(
  a: Pick<Args, 'harness' | 'session' | 'cwd' | 'isAll'>,
  all: SessionInfo[] = listSessions(),
): SessionInfo | null {
  const pool = all.filter(s => !a.harness || s.harness === a.harness)
  if (a.session)
    return (
      pool.find(s => s.session === a.session) ??
      (a.harness
        ? {
            harness: a.harness,
            session: a.session,
            file: sessionPath(a.harness, a.session),
            updatedAt: 0,
            cwd: null,
            title: null,
          }
        : null)
    )
  return (
    pool.find(s => s.cwd && (isUnder(a.cwd, s.cwd) || isUnder(s.cwd, a.cwd))) ?? (a.isAll ? (pool[0] ?? null) : null)
  )
}

function copy(text: string): boolean {
  if (process.platform === 'darwin') return spawnSync('pbcopy', { input: text }).status === 0
  // OSC 52: the terminal (or tmux with set-clipboard) puts it on the clipboard.
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
  return true
}

function watch(a: Args) {
  const out = process.stdout
  const isTTY = process.stdin.isTTY === true
  let target: SessionInfo | null = pick(a)
  const isPinned = a.session !== undefined
  const v: View = {
    session: target ? load(target.harness, target.session) : null,
    waitingFor: a.cwd.replace(process.env.HOME ?? '\0', '~'),
    selId: null,
    top: 0,
    draft: null,
    isClearing: false,
    isHelp: false,
    isFocused: true,
    message: null,
    width: out.columns || 60,
    height: out.rows || 20,
    isMac: process.platform === 'darwin',
    keys: keyMap({}),
  }
  let last = ''
  let lastKeyAt = 0
  let messageTimer: NodeJS.Timeout | undefined
  let drag: { id: string } | null = null
  let lastRows: ReturnType<typeof render> | null = null
  /** The handoff picker: other sessions in this folder, chosen by number. */
  let targets: SessionInfo[] | null = null
  /** The picker takes a list into this session rather than giving this one away. */
  let isTaking = false
  let isPinnedNow = isPinned

  const draw = () => {
    v.width = out.columns || 60
    v.height = out.rows || 20
    const r = render(v)
    lastRows = r
    v.top = r.top
    const frame = `\x1b[H${r.lines.map(l => `${l}\x1b[K`).join('\r\n')}\x1b[J`
    if (frame !== last) out.write(frame)
    last = frame
  }
  const say = (m: string) => {
    v.message = m
    clearTimeout(messageTimer)
    messageTimer = setTimeout(() => {
      v.message = null
      draw()
    }, 2500)
  }

  const known = new Set<string>()
  const reload = () => {
    if (!isPinnedNow && !v.draft) {
      const next = pick(a)
      if (next && (!target || next.file !== target.file)) {
        target = next
        v.selId = null
        v.top = 0
        known.clear()
      }
    }
    if (!target) return draw()
    const s = load(target.harness, target.session)
    const isFirst = v.session === null || known.size === 0
    // Follow tasks the tracker adds, unless the person is moving around or typing.
    const added = s.tasks.filter(t => !known.has(t.id) && t.by === 'agent')
    for (const t of s.tasks) known.add(t.id)
    v.session = s
    if (!isFirst && added[0] && !v.draft && Date.now() - lastKeyAt > 3000) v.selId = added[0].id
    if (!v.selId || !s.tasks.some(t => t.id === v.selId)) v.selId = render(v).rows[0]?.id ?? null
    draw()
  }

  const act = (op: Op) => {
    if (!target) return
    const before = new Set(v.session?.tasks.map(t => t.id))
    const s = update(target.harness, target.session, x => edit(x, op))
    for (const t of s.tasks) known.add(t.id)
    v.session = s
    const fresh = s.tasks.find(t => !before.has(t.id))
    if (fresh) v.selId = fresh.id
    draw()
  }

  const rowsNow = () => lastRows?.rows.filter(r => !r.isDraft) ?? []
  const selIndex = () => rowsNow().findIndex(r => r.id === v.selId)
  const moveSel = (to: number) => {
    const rs = rowsNow()
    if (!rs.length) return
    v.selId = rs[Math.max(0, Math.min(rs.length - 1, to))]?.id ?? null
  }

  const onAction = (action: KeyAction) => {
    const s = v.session
    const id = v.selId
    const i = selIndex()
    const sel = rowsNow()[i]
    switch (action) {
      case 'up':
        return moveSel(i - 1)
      case 'down':
        return moveSel(i + 1)
      case 'top':
        return moveSel(0)
      case 'bottom':
        return moveSel(rowsNow().length - 1)
      case 'reorder-up':
        return id && act({ op: 'up', id })
      case 'reorder-down':
        return id && act({ op: 'down', id })
      case 'nest':
        return id && act({ op: 'indent', id })
      case 'lift':
        return id && act({ op: 'outdent', id })
      case 'fold':
        if (sel?.kids && !sel.isCollapsed) return act({ op: 'collapse', id: sel.id, value: true })
        {
          const parent = s?.tasks.find(t => t.id === id)?.parent
          if (parent) v.selId = parent
        }
        return
      case 'unfold':
        if (sel?.kids && sel.isCollapsed) return act({ op: 'collapse', id: sel.id, value: false })
        return
      case 'check':
        return id && act({ op: 'toggle', id })
      case 'edit':
        if (sel) v.draft = { id: sel.id, after: null, asChild: false, line: { text: sel.text, cur: sel.text.length } }
        return
      case 'add':
      case 'add-sub':
        v.draft = { id: null, after: id, asChild: action === 'add-sub' && id !== null, line: { text: '', cur: 0 } }
        return
      case 'delete': {
        if (!id) return
        const nextSel = rowsNow()[i + 1]?.id ?? rowsNow()[i - 1]?.id ?? null
        act({ op: 'delete', id })
        v.selId = nextSel
        return
      }
      case 'next':
        if (id) {
          act({ op: 'next', id })
          say('Told the agent to do this next')
        }
        return
      case 'current': {
        const cur = s?.tasks.find(t => t.status === 'active') ?? s?.tasks.find(t => t.status === 'pending')
        if (cur) v.selId = cur.id
        return
      }
      case 'hide-done':
        return act({ op: 'hideDone' })
      case 'copy':
        if (s) say(copy(toMarkdown(s.tasks)) ? 'Copied the list as Markdown' : 'Could not reach the clipboard')
        return
      case 'send':
        if (s?.pending.length) {
          act({ op: 'send' })
          say('Sending your edits at the first chance')
        } else say('No edits are waiting')
        return
      case 'undo':
        return act({ op: 'undo' })
      case 'clear':
        if (v.isClearing) {
          v.isClearing = false
          act({ op: 'clear' })
          say('Cleared. Undo brings it back.')
        } else v.isClearing = true
        return
      case 'open':
        return
    }
  }

  const handOff = async (pickedSession: SessionInfo, isTake: boolean) => {
    if (!target) return
    clearTimeout(messageTimer)
    v.message = `${isTake ? 'Taking that list over' : 'Giving the list away'}: writing a short summary…`
    draw()
    const me = { ...target, cwd: target.cwd ?? a.cwd }
    const r = await (
      isTake
        ? takeList(me, null, { ask: defaultAsk(), from: pickedSession })
        : giveList(me, null, { ask: defaultAsk(), to: pickedSession })
    ).catch(e => ({ isDone: false, text: `That failed: ${String(e)}`, session: null }))
    // Giving: follow the list to its new home.
    if (r.isDone && !isTake) {
      target = pickedSession
      isPinnedNow = true
      known.clear()
      v.selId = null
    }
    reload()
    say(r.text)
    draw()
  }

  const submitDraft = () => {
    const d = v.draft
    v.draft = null
    if (!d) return
    const text = d.line.text.trim()
    if (!text) return
    if (d.id) act({ op: 'edit', id: d.id, text })
    else act({ op: 'add', text, after: d.after, asChild: d.asChild })
  }

  const onKey = (p: Press) => {
    lastKeyAt = Date.now()
    if (v.draft) {
      const r = editLine(v.draft.line, p)
      if (r === 'submit') submitDraft()
      else if (r === 'cancel') v.draft = null
      else if (r) v.draft = { ...v.draft, line: r }
      return draw()
    }
    if (p.ctrl && p.key === 'c') return quit()
    if (targets) {
      const n = Number(p.key)
      const picked = Number.isInteger(n) && n >= 1 ? targets[n - 1] : undefined
      targets = null
      v.message = null
      if (picked) void handOff(picked, isTaking)
      return draw()
    }
    if (v.keys.handoff.some(k => keyMatches(k, p))) {
      if (!target) return draw()
      // A list with open work goes to another agent; an empty or finished one takes a list over.
      const c = handoffChoices(target, target.cwd ?? a.cwd)
      isTaking = c.mode === 'take'
      if (!c.options.length) {
        say(
          isTaking
            ? 'No unfinished list in this folder to take over'
            : 'No other agent in this folder yet: start one here first',
        )
        return draw()
      }
      targets = c.options
      clearTimeout(messageTimer)
      v.message = `${isTaking ? 'Take over' : 'Give to'}: ${targets.map((t, i) => `${i + 1} ${choiceLabel(t)}`).join(' · ')} · esc cancels`
      return draw()
    }
    if (v.isClearing && !keyMatches(v.keys.clear[0] ?? 'C', p)) {
      v.isClearing = false
      return draw()
    }
    if (p.key === 'q' && !p.ctrl && !p.meta) return quit()
    if (p.key === '?') {
      v.isHelp = !v.isHelp
      return draw()
    }
    if (p.key === 'escape') {
      v.isHelp = false
      return draw()
    }
    for (const [action, specs] of Object.entries(v.keys) as [KeyAction, string[]][]) {
      if (specs.some(spec => keyMatches(spec, p))) {
        onAction(action)
        break
      }
    }
    draw()
  }

  const onMouse = (m: { button: number; x: number; y: number; isDown: boolean; isWheel: boolean }) => {
    if (!lastRows || v.draft) return
    if (m.isWheel) {
      if (m.isDown) moveSel(selIndex() + (m.button === 0 ? -1 : 1))
      return draw()
    }
    const row = lastRows.rows[m.y - 1 - lastRows.listTop + lastRows.top]
    if (m.isDown && m.button === 0) {
      if (!row) return
      v.selId = row.id
      // A click on the status mark checks it off.
      const markCol = row.depth * 2 + 3
      if (m.x === markCol || m.x === markCol + 1) act({ op: 'toggle', id: row.id })
      else drag = { id: row.id }
      return draw()
    }
    if (!m.isDown && drag) {
      const from = drag.id
      drag = null
      if (row && row.id !== from) {
        const fromAt = lastRows.rows.findIndex(r => r.id === from)
        const toAt = lastRows.rows.findIndex(r => r.id === row.id)
        act({ op: 'drop', id: from, target: row.id, pos: toAt > fromAt ? 'after' : 'before' })
      }
    }
  }

  let isQuitting = false
  const quit = () => {
    if (isQuitting) return
    isQuitting = true
    if (isTTY) {
      out.write('\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?25h\x1b[?1049l')
      process.stdin.setRawMode(false)
    }
    process.exit(0)
  }

  if (isTTY) {
    out.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?1004h\x1b[?2004h')
    process.stdin.setRawMode(true)
  }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    for (const i of decode(chunk)) {
      if (i.type === 'key') onKey(i)
      else if (i.type === 'mouse') onMouse(i)
      else if (i.type === 'paste') {
        if (v.draft) v.draft = { ...v.draft, line: pasteLine(v.draft.line, i.text) }
        draw()
      } else {
        v.isFocused = i.isIn
        // Looking at the pane clears the "new" marks.
        if (!i.isIn && target && v.session?.tasks.some(t => t.isNew)) {
          v.session = update(target.harness, target.session, seen)
        }
        draw()
      }
    }
  })
  process.on('SIGWINCH', draw)
  out.on('resize', draw)
  process.on('SIGTERM', quit)
  process.on('SIGHUP', quit)

  // The adapter writes the file from another process: watch its folder, and poll as a backstop.
  let pending: NodeJS.Timeout | undefined
  const soon = () => {
    clearTimeout(pending)
    pending = setTimeout(reload, 40)
  }
  const dir = path.join(home(), 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.watch(dir, { recursive: true }, soon)
  } catch {
    // No recursive watch here: the poll below covers it.
  }
  setInterval(reload, 1000)
  reload()
}

function cliPath() {
  return fileURLToPath(import.meta.url)
}

function open(a: Args) {
  const words = [process.execPath, '--no-warnings=ExperimentalWarning', cliPath(), 'watch', '--cwd', a.cwd]
  if (a.harness) words.push('--harness', a.harness)
  if (a.session) words.push('--session', a.session)
  if (a.isAll) words.push('--all')
  const quoted = words.map(w => `'${w.replace(/'/g, `'\\''`)}'`).join(' ')
  if (process.env.TMUX) {
    const r = spawnSync('tmux', ['split-window', '-h', '-d', '-l', a.size, '-c', a.cwd, quoted], { stdio: 'inherit' })
    process.exit(r.status ?? 1)
  }
  if (process.env.REX_BLOCK) {
    const r = spawnSync('rex', ['split', '-b', process.env.REX_BLOCK, '--focus=false', '--', ...words], {
      stdio: 'inherit',
    })
    process.exit(r.status ?? 1)
  }
  console.log(`Not inside tmux or Rex. Run this in a split of your own:\n  ${quoted}`)
}

function status(a: Args) {
  const t = pick(a)
  if (!t) return
  const s: Session = load(t.harness, t.session)
  const m = summary(s)
  if (a.isJson)
    return console.log(JSON.stringify({ harness: t.harness, session: t.session, ...m, pending: s.pending.length }))
  if (!m.total) return
  console.log(
    `☐ ${m.done}/${m.total}${m.current ? ` · ${m.current}` : ''}${m.newCount ? ` · ${m.newCount} new` : ''}${s.pending.length ? ' · edits queued' : ''}`,
  )
}

function list(a: Args) {
  const all = listSessions().filter(s => !a.harness || s.harness === a.harness)
  if (a.isJson) return console.log(JSON.stringify(all, null, 2))
  for (const s of all) {
    const m = summary(load(s.harness, s.session))
    const when = new Date(s.updatedAt).toLocaleString()
    console.log(
      `${s.harness.padEnd(12)} ${s.session.slice(0, 36).padEnd(37)} ${`${m.done}/${m.total}`.padEnd(7)} ${when}  ${s.cwd ?? ''}`,
    )
  }
}

/**
 * The agent session this command was typed in, when an agent runs it (Codex's
 * `!task-pane take`): Codex names its thread in CODEX_THREAD_ID.
 */
function caller(a: Args): SessionInfo | null {
  if (a.session || a.harness) return null
  const thread = process.env.CODEX_THREAD_ID
  if (!thread) return null
  const s = load('codex', thread)
  return {
    harness: 'codex',
    session: thread,
    file: sessionPath('codex', thread),
    updatedAt: s.updatedAt,
    cwd: s.cwd ?? a.cwd,
    title: s.title,
  }
}

/** `task-pane take [agent]`: into the calling agent's session, else this folder's newest (or -H/-s). */
async function takeCmd(a: Args) {
  const into = caller(a) ?? pick(a)
  if (!into) return console.log('No agent session in this folder to take the list into. Start one here first.')
  const r = await takeList({ ...into, cwd: into.cwd ?? a.cwd }, a.agent, { ask: a.isNoSummary ? null : defaultAsk() })
  console.log(r.isDone ? `${harnessLabel(into.harness)}: ${r.text}` : r.text)
}

/** `task-pane give <agent>`: this folder's newest unfinished list (or -H/-s) goes to that agent. */
async function giveCmd(a: Args) {
  const typed = a.agent ?? a.to
  const from =
    caller(a) ??
    (a.session ? pick(a) : null) ??
    takeable(a.cwd).find(
      s => (!a.harness || s.harness === a.harness) && (!typed || giveTargets(a.cwd, s, typed).length),
    ) ??
    null
  if (!from)
    return console.log(
      `No unfinished ${a.harness ? `${harnessLabel(a.harness)} ` : ''}task list in this folder to give.`,
    )
  const r = await giveList({ ...from, cwd: from.cwd ?? a.cwd }, typed, { ask: a.isNoSummary ? null : defaultAsk() })
  console.log(r.isDone ? `${harnessLabel(from.harness)}: ${r.text}` : r.text)
}

/**
 * `task-pane install AGENT`: sets task-pane up in that agent, pointing at this copy of
 * task-pane (the npm package, or a clone of the repo; both have the same layout).
 */
function install(typed?: string) {
  const self = cliPath()
  const root = path.resolve(path.dirname(self), '..', '..', '..')
  const ext = path.extname(self)
  const isClone = fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'inherit' }).status ?? 1
  const script = (rel: string, args: string[]) =>
    run(process.execPath, ['--no-warnings', path.join(root, `${rel}${ext}`), ...args])
  switch (agentName(typed)) {
    case 'codex':
      process.exit(script('adapters/codex/src/cli', ['install', '--apply']))
      break
    case 'antigravity': {
      const out = path.join(home(), 'antigravity', 'plugin', 'task-pane')
      if (script('adapters/antigravity/src/cli', ['build-plugin', '--out', out])) process.exit(1)
      const status = run('agy', ['plugin', 'install', out])
      if (status) console.log(`Install it yourself with: agy plugin install ${out}`)
      process.exit(status)
      break
    }
    case 'pi':
      console.log(
        isClone
          ? `Run pi with it once: pi -e ${path.join(root, 'adapters', 'pi')}\nOr add that folder to "extensions" in ~/.pi/agent/settings.json.`
          : 'Run: pi install npm:task-pane',
      )
      break
    case 'opencode':
      console.log(
        `Add this to "plugins" in ~/.config/opencode/opencode.jsonc (or a project's .opencode/opencode.jsonc):\n  ${JSON.stringify(isClone ? path.join(root, 'adapters', 'opencode') : 'task-pane')}`,
      )
      break
    case 'claude-code':
      console.log('In Claude Code, run: /plugin install task-pane --marketplace Amir-Abushanab/task-pane')
      break
    default:
      console.log('usage: task-pane install claude | codex | opencode | pi | antigravity')
      process.exitCode = typed ? 2 : 0
  }
}

const HELP = `task-pane: the agent's task list in a terminal pane.

  task-pane [watch]   Show and edit the list for this folder's newest agent session
  task-pane open      Open it in a tmux (or Rex) split beside the current pane
  task-pane status    One line for a status bar: "☐ 2/5 · Fix the bug"
  task-pane list      Every stored session
  task-pane take [AGENT]  The newest session here takes over an unfinished list (AGENT's, if named)
  task-pane give AGENT    This folder's newest unfinished list goes to AGENT's session here
  task-pane install AGENT Set task-pane up in AGENT

Options:
  -H, --harness NAME  Only this agent: claude-code, codex, opencode, pi, antigravity
  -s, --session ID    This session (follows the newest one for the folder otherwise)
  -C, --cwd DIR       The folder to match sessions against (default: here)
  -a, --all           With no session for the folder, show the newest of any
      --size N        Split size for open (default 38%)
      --json          Machine-readable list and status
      --no-summary    take/give: skip the model-written summary

AGENT is claude (claude-code), codex, opencode, pi or antigravity (agy). -H or
-s picks the session that takes or gives, when it isn't the newest one here.
Every agent has the same words: /taskpane take|give in Claude Code, /tasks
take|give in OpenCode and pi; H in any pane gives a list with open work, or,
on an empty list, takes one over. TASK_PANE_CARRY_HOURS=6 makes a new session take
over the folder's latest unfinished list by itself (off by default).

Sessions live in ${home()}/sessions/.`

function main() {
  const a = parseArgs(process.argv.slice(2))
  if (a.cmd === 'watch') return watch(a)
  if (a.cmd === 'open') return open(a)
  if (a.cmd === 'status') return status(a)
  if (a.cmd === 'list') return list(a)
  if (a.cmd === 'install') return install(a.agent)
  if (a.cmd === 'take') return void takeCmd(a)
  if (a.cmd === 'give' || a.cmd === 'handoff') return void giveCmd(a)
  console.log(HELP)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === cliPath()) main()
