// The list inside pi: a non-capturing overlay on the right that takes the
// keyboard when you focus it, and a compact widget above the editor when the
// terminal is too narrow for the overlay.
import { spawn } from 'node:child_process'
import { Input, type Component, type Focusable, type OverlayHandle, type TUI } from '@earendil-works/pi-tui'
import { summary, toMarkdown, visibleRows, type Op, type Row } from '@task-pane/core'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Controller } from './controller.ts'
import { actionFor, isEscape } from './keys.ts'
import { renderCompact, renderPane, type Styler } from './view.ts'

/** Below this many columns the overlay would cover too much of the chat: the widget shows instead. */
const WIDE = 100
const WIDGET = 'task-pane'

type Editing = { index: number; isNew: boolean; asChild: boolean; depth: number; id: string | null; input: Input }

function copyText(text: string): Promise<boolean> {
  const cmd =
    process.platform === 'darwin'
      ? ['pbcopy']
      : process.platform === 'win32'
        ? ['clip']
        : process.env.WAYLAND_DISPLAY
          ? ['wl-copy']
          : ['xclip', '-selection', 'clipboard']
  return new Promise(resolve => {
    try {
      const p = spawn(cmd[0]!, cmd.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] })
      p.on('error', () => resolve(false))
      p.on('close', code => resolve(code === 0))
      p.stdin.end(text)
    } catch {
      resolve(false)
    }
  })
}

export class TaskPane implements Component, Focusable {
  focused = false
  cursor = 0
  private top = 0
  private editing: Editing | null = null
  private clearArmedAt = 0
  private notice: { text: string; until: number } | null = null

  private readonly c: Controller
  private readonly tui: TUI
  private readonly theme: Styler
  private readonly onEscape: () => void

  constructor(c: Controller, tui: TUI, theme: Styler, onEscape: () => void) {
    this.c = c
    this.tui = tui
    this.theme = theme
    this.onEscape = onEscape
  }

  /** Whether the overlay draws at this terminal width. */
  wants(cols: number): boolean {
    if (this.focused) return true
    if (!this.c.shown || cols < WIDE) return false
    return this.c.s.tasks.length > 0 || this.c.tracking !== null
  }

  private rows(): Row[] {
    return visibleRows(this.c.s)
  }

  private say(text: string) {
    this.notice = { text, until: Date.now() + 2500 }
    setTimeout(() => this.tui.requestRender(), 2600).unref?.()
  }

  render(width: number): string[] {
    const rows = this.rows()
    if (!this.focused && !this.wants(WIDE)) return []
    this.cursor = Math.min(Math.max(0, this.cursor), Math.max(0, rows.length - 1))
    const sm = summary(this.c.s)
    const e = this.editing
    let line = ''
    if (e) {
      e.input.focused = this.focused
      line = e.input.render(Math.max(8, width - 8 - e.depth * 2))[0] ?? ''
    }
    const notice = this.notice && this.notice.until > Date.now() ? this.notice.text : null
    const status = [notice, this.c.statusText()].filter(Boolean).join(' · ') || null
    const maxHeight = Math.max(8, Math.floor((this.tui.terminal?.rows ?? 30) * 0.8))
    const out = renderPane(
      {
        rows,
        done: sm.done,
        total: sm.total,
        focused: this.focused,
        cursor: this.cursor,
        editing: e ? { index: e.index, isNew: e.isNew, depth: e.depth, line } : null,
        status,
        hideDone: this.c.s.hideDone,
        isMac: process.platform === 'darwin',
      },
      width,
      maxHeight,
      this.theme,
      this.top,
    )
    this.top = out.top
    return out.lines
  }

  invalidate() {}

  /** Moves the cursor to `id` after an edit reshaped the rows. */
  private follow(id: string | undefined) {
    if (!id) return
    const i = this.rows().findIndex(r => r.id === id)
    if (i >= 0) this.cursor = i
  }

  private op(o: Op, followId?: string) {
    this.c.apply(o)
    this.follow(followId)
  }

  private startEdit(kind: 'edit' | 'add' | 'add-sub') {
    const rows = this.rows()
    const r = rows[this.cursor]
    if (kind === 'edit' && !r) return
    const input = new Input()
    if (kind === 'edit' && r) input.setValue(r.text)
    const asChild = kind === 'add-sub' && r !== undefined
    this.editing = {
      index: r ? this.cursor : -1,
      isNew: kind !== 'edit',
      asChild,
      depth: r ? r.depth + (asChild ? 1 : 0) : 0,
      id: r?.id ?? null,
      input,
    }
    input.onSubmit = value => this.finishEdit(value)
    input.onEscape = () => {
      this.editing = null
      this.tui.requestRender()
    }
  }

  private finishEdit(value: string) {
    const e = this.editing
    this.editing = null
    const text = value.replace(/\s+/g, ' ').trim()
    if (!e || !text) return this.tui.requestRender()
    if (e.isNew) {
      const before = new Set(this.c.s.tasks.map(t => t.id))
      // An added subtask goes under a folded parent: unfold it so the new row shows.
      if (e.asChild && e.id) this.c.apply({ op: 'collapse', id: e.id, value: false })
      this.c.apply({ op: 'add', text, after: e.id, asChild: e.asChild })
      this.follow(this.c.s.tasks.find(t => !before.has(t.id))?.id)
    } else if (e.id) this.c.apply({ op: 'edit', id: e.id, text })
    this.tui.requestRender()
  }

  handleInput(data: string): void {
    if (this.editing) {
      this.editing.input.handleInput(data)
      this.tui.requestRender()
      return
    }
    if (isEscape(data)) return this.onEscape()
    const a = actionFor(data)
    if (!a) return
    const rows = this.rows()
    const r = rows[this.cursor]
    switch (a) {
      case 'up':
        this.cursor = Math.max(0, this.cursor - 1)
        break
      case 'down':
        this.cursor = Math.min(rows.length - 1, this.cursor + 1)
        break
      case 'top':
        this.cursor = 0
        break
      case 'bottom':
        this.cursor = rows.length - 1
        break
      case 'reorder-up':
        if (r) this.op({ op: 'up', id: r.id }, r.id)
        break
      case 'reorder-down':
        if (r) this.op({ op: 'down', id: r.id }, r.id)
        break
      case 'nest':
        if (r) this.op({ op: 'indent', id: r.id }, r.id)
        break
      case 'lift':
        if (r) this.op({ op: 'outdent', id: r.id }, r.id)
        break
      case 'fold':
        if (r && r.kids && !r.isCollapsed) this.op({ op: 'collapse', id: r.id, value: true }, r.id)
        else if (r) this.follow(this.c.s.tasks.find(t => t.id === r.id)?.parent ?? undefined)
        break
      case 'unfold':
        if (r?.isCollapsed) this.op({ op: 'collapse', id: r.id, value: false }, r.id)
        break
      case 'check':
        if (r) this.op({ op: 'toggle', id: r.id }, r.id)
        break
      case 'edit':
      case 'add':
      case 'add-sub':
        this.startEdit(a)
        break
      case 'delete':
        if (r) this.op({ op: 'delete', id: r.id })
        break
      case 'next':
        if (r) {
          this.op({ op: 'next', id: r.id }, r.id)
          this.say(this.c.s.isWorking ? 'the agent switches at its next step' : 'sent with your next message')
        }
        break
      case 'current': {
        const i = rows.findIndex(x => x.status === 'active')
        if (i >= 0) this.cursor = i
        break
      }
      case 'hide-done':
        this.op({ op: 'hideDone' }, r?.id)
        break
      case 'copy':
        void copyText(toMarkdown(this.c.s.tasks)).then(ok =>
          this.say(ok ? 'copied as Markdown' : 'no clipboard tool found'),
        )
        break
      case 'send':
        if (!this.c.s.pending.length) this.say('no edits to send')
        else {
          this.op({ op: 'send' })
          this.say('sent')
        }
        break
      case 'undo':
        this.op({ op: 'undo' })
        break
      case 'clear':
        if (Date.now() - this.clearArmedAt < 2000) {
          this.clearArmedAt = 0
          this.op({ op: 'clear' })
        } else {
          this.clearArmedAt = Date.now()
          this.say('press C again to clear the list')
        }
        break
      case 'handoff':
        void this.c.pickMove().then(m => {
          if (m) this.say(m)
          this.tui.requestRender()
        })
        break
      case 'open':
        break
    }
    this.tui.requestRender()
  }
}

/** Owns the overlay, the narrow-terminal widget and the footer status for one session. */
export class PaneUi {
  pane: TaskPane | null = null
  private handle: OverlayHandle | null = null
  private close: (() => void) | null = null
  private tui: TUI | null = null
  private off: (() => void) | null = null

  private readonly c: Controller

  constructor(c: Controller) {
    this.c = c
  }

  attach(ctx: Pick<ExtensionContext, 'mode' | 'hasUI' | 'ui'>) {
    if (!ctx.hasUI) return
    const ui = ctx.ui
    this.off = this.c.onChange(() => {
      ui.setStatus(WIDGET, this.c.footerText())
      this.tui?.requestRender()
    })
    ui.setStatus(WIDGET, this.c.footerText())
    if (ctx.mode !== 'tui') return
    void ui.custom<void>(
      (tui, theme, _kb, done) => {
        this.tui = tui
        this.close = () => done()
        this.pane = new TaskPane(this.c, tui, theme, () => this.blur())
        return this.pane
      },
      {
        overlay: true,
        overlayOptions: {
          anchor: 'top-right',
          width: '30%',
          minWidth: 34,
          maxHeight: '80%',
          margin: { top: 1, right: 1 },
          nonCapturing: true,
          visible: cols => this.pane?.wants(cols) ?? false,
        },
        onHandle: h => {
          this.handle = h
        },
      },
    )
    ui.setWidget(WIDGET, (tui, theme) => ({
      render: (width: number) => {
        if (!this.c.shown || this.pane?.focused || (tui.terminal?.columns ?? width) >= WIDE) return []
        const sm = summary(this.c.s)
        return renderCompact(visibleRows(this.c.s), sm.done, sm.total, width, theme)
      },
      invalidate() {},
    }))
  }

  detach(ctx?: Pick<ExtensionContext, 'hasUI' | 'ui'>) {
    this.off?.()
    this.off = null
    this.close?.()
    this.close = null
    this.handle = null
    this.pane = null
    if (ctx?.hasUI) {
      ctx.ui.setWidget(WIDGET, undefined)
      ctx.ui.setStatus(WIDGET, undefined)
    }
  }

  get isFocused() {
    return this.handle?.isFocused() ?? false
  }

  focus(): boolean {
    if (!this.handle || !this.pane) return false
    this.c.setShown(true)
    this.handle.setHidden(false)
    this.handle.focus()
    this.pane.focused = true
    this.c.setFocused(true)
    this.tui?.requestRender()
    return true
  }

  blur() {
    if (this.handle?.isFocused()) this.handle.unfocus()
    if (this.pane) this.pane.focused = false
    this.c.setFocused(false)
    this.tui?.requestRender()
  }

  toggleFocus(): boolean {
    if (this.isFocused) {
      this.blur()
      return true
    }
    return this.focus()
  }

  setShown(v: boolean) {
    if (!v && this.isFocused) this.blur()
    this.c.setShown(v)
    this.tui?.requestRender()
  }
}
