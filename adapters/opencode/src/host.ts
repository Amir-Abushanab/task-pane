// The parts of OpenCode v2's server plugin context this adapter uses, typed
// structurally from @opencode/plugin 2.5.1 (dist/promise/*.d.ts and
// @opencode/client's generated types). Kept local so the adapter needs no
// install: OpenCode passes the real context at runtime.

export type ModelRef = { providerID: string; id: string; variant?: string }

/** `Model.Info`, trimmed to what picking a tracker model reads. */
export type ModelInfo = {
  id: string
  providerID: string
  name?: string
  type?: string
  status?: string
  enabled?: boolean
  cost?: readonly { input: number; output: number }[]
}

export type SessionInfo = { id: string; parentID?: string; title?: string; model?: ModelRef }

export type SyntheticInput = {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, string | number | boolean | null>
  delivery?: 'steer' | 'queue'
  resume?: boolean
}

type Registration = { dispose(): Promise<void> }

/** `ctx.tool.hook("execute.after", …)`'s event. */
export type ToolAfter = {
  readonly tool: string
  readonly sessionID: string
  readonly input: unknown
} & (
  | { readonly status: 'completed'; result: { content?: readonly unknown[]; output?: unknown } }
  | { readonly status: 'error'; error: { message?: string } }
)

/** `ctx.session.hook("prompt", …)`'s event. */
type PromptHook = { readonly sessionID: string; prompt: { text: string } }

/** The events this adapter subscribes to (`ctx.event.subscribe`). */
export type OpenCodeEvent =
  | { type: 'session.execution.started'; data: { sessionID: string } }
  | { type: 'session.execution.succeeded'; data: { sessionID: string } }
  | { type: 'session.execution.failed'; data: { sessionID: string } }
  | { type: 'session.execution.interrupted'; data: { sessionID: string } }
  | { type: 'session.text.ended'; data: { sessionID: string; text: string } }
  | { type: 'session.renamed'; data: { sessionID: string; title: string } }

export const EVENT_TYPES = [
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.text.ended',
  'session.renamed',
] as const satisfies readonly OpenCodeEvent['type'][]

type CommandInvocation = { readonly sessionID: string; readonly prompt: { readonly text: string } }

/** The server plugin context (`Plugin.define({ setup(ctx) })`), the parts used here. */
export type ServerContext = {
  readonly app?: { readonly version: string }
  readonly location: { readonly directory: string }
  readonly options?: Readonly<Record<string, unknown>>
  readonly model: {
    list(): Promise<{ data: ModelInfo[] }>
    default(): Promise<{ data: ModelInfo | null }>
  }
  readonly experimental: {
    readonly generate: { text(input: { prompt: string; model?: ModelRef }): Promise<{ text: string }> }
  }
  readonly session: {
    get(input: { sessionID: string }): Promise<SessionInfo>
    context(input: { sessionID: string }): Promise<readonly unknown[]>
    synthetic(input: SyntheticInput): Promise<unknown>
    hook(name: 'prompt', cb: (e: PromptHook) => Promise<void> | void): Promise<Registration>
  }
  readonly tool: {
    hook(name: 'execute.after', cb: (e: ToolAfter) => Promise<void> | void): Promise<Registration>
  }
  readonly event: {
    subscribe(options: { types: readonly OpenCodeEvent['type'][]; signal?: AbortSignal }): AsyncIterable<OpenCodeEvent>
  }
  readonly command: {
    transform(
      cb: (editor: {
        add(def: { name: string; description?: string; execute(i: CommandInvocation): Promise<void> }): void
      }) => void,
    ): Promise<Registration>
  }
}

// --- The TUI part ------------------------------------------------------------

/** An OpenTUI colour (`RGBA`); opaque here. */
type Color = object

/** `@opencode/theme/tui`'s ResolvedTheme, the tokens used here. */
export type Theme = {
  readonly text: {
    readonly base: Color
    readonly muted: Color
    readonly faint: Color
    readonly feedback: Readonly<
      Record<'error' | 'warning' | 'success' | 'info', { readonly base: Color; readonly muted: Color }>
    >
  }
  readonly background: { readonly selection: Color; readonly raised: { readonly base: Color } }
  readonly hue: Readonly<
    Record<
      'accent' | 'interactive' | 'neutral',
      Readonly<Record<100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900, Color>>
    >
  >
}

/** `@opencode/plugin/tui`'s PanelInput. */
export type PanelInput = {
  readonly name: string
  readonly sessionID: string
  readonly width: number
  readonly presentation: 'panel' | 'fullscreen'
  readonly focused: boolean
  readonly focus: () => void
  readonly close: () => void
  readonly toggleFullscreen: () => void
}

type KeymapCommand = {
  readonly id?: string
  readonly title?: string
  readonly description?: string
  readonly group?: string
  readonly enabled?: boolean | (() => boolean)
  readonly bind?: false | string
  readonly palette?: true
  readonly slash?: { readonly name: string; readonly aliases?: string[]; readonly arguments?: true }
  readonly run: (input?: string) => void | false | Promise<void>
}

/** The TUI plugin context (`@opencode/plugin/tui`), the parts used here. */
export type TuiContext = {
  readonly options: Readonly<Record<string, unknown>>
  readonly theme: Theme
  readonly renderer: { readonly height: number; readonly width: number; copyToClipboardOSC52?(text: string): boolean }
  readonly client: {
    readonly session: { command(input: { sessionID: string; name: string; text: string }): Promise<void> }
  }
  readonly keymap: {
    layer(
      factory: () => {
        mode?: string
        priority?: number
        enabled?: boolean | (() => boolean)
        commands?: readonly KeymapCommand[]
      },
    ): void
  }
  readonly ui: {
    slot(claim: {
      append: 'sidebar.content' | 'sidebar.footer' | 'session.composer.top'
      render: (input: { readonly sessionID: string }) => unknown
    }): () => void
    slot(claim: { append: 'session.panel'; render: (input: PanelInput) => unknown }): () => void
    slot(claim: { append: 'app'; render: () => unknown }): () => void
    readonly panel: {
      open(name: string, options?: { presentation?: 'panel' | 'fullscreen' }): boolean
      close(): void
      current(): { readonly name: string; readonly sessionID: string } | undefined
    }
    readonly router: { current(): { readonly type: string; readonly sessionID?: string } }
    readonly dialog: {
      prompt(o: {
        title: string
        description?: string
        placeholder?: string
        value?: string
      }): Promise<string | undefined>
      confirm(o: {
        title: string
        message: string
        label?: { confirm?: string; cancel?: string }
      }): Promise<boolean | undefined>
    }
    readonly toast: {
      show(o: {
        title?: string
        message: string
        variant?: 'info' | 'success' | 'warning' | 'error'
        duration?: number
      }): void
    }
  }
}
