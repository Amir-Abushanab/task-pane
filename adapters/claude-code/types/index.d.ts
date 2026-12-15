export type Status = 'pending' | 'active' | 'done'

export type Task = {
  id: string
  text: string
  status: Status
  /** The parent task's id; null at the top level. */
  parent: string | null
  /** Who added it. */
  by: 'agent' | 'user'
  /** The person set its status: the tracker leaves it alone. */
  isStatusLocked: boolean
  isCollapsed: boolean
  /** The tracker added it while the person was away: shown bold until they have looked. */
  isNew?: true
}

/**
 * Which model keeps the list: `main` asks the session's own model over the
 * cached conversation; `haiku` asks Haiku over a digest of recent messages;
 * `mix` uses main when a plan forms (a turn's first sync, its end, a manual
 * sync) and Haiku for progress in between, falling back to main.
 */
export type Mode = 'main' | 'haiku' | 'mix'

/** Which model answered a tracker call. */
export type Engine = 'main' | 'haiku'

/** What calls to one model, or for one strategy, have cost. */
export type Spend = {
  runs: number
  errors: number
  /** Syncs skipped because the conversation's cache was cold. */
  skippedCold: number
  inTokens: number
  cachedTokens: number
  outTokens: number
  /** Estimated from list prices; `isPriced` false when a model's price is unknown. */
  usd: number
  isPriced: boolean
  ms: number
}

/** What the side tracker has done this session. */
export type Tracker = {
  mode: Mode
  isPaused: boolean
  /** Shows what the tracker costs (estimated from list prices). Off by default. */
  showCost: boolean
  /** Shows the context window and prompt-cache state. Off by default. */
  showCache: boolean
  /** Hides finished tasks in the pane. */
  hideDone: boolean
  /** Keys the person rebound, by action; every other action keeps its defaults. */
  keys: Record<string, string[]>
  lastError: string | null
  lastMs: number | null
  main: Spend
  haiku: Spend
}

/** One tracker call made while comparing. */
export type CompareEntry = {
  at: number
  reason: string
  strategy: Mode
  engine: Engine
  model: string
  ms: number
  usd: number | null
  inTokens: number
  cachedTokens: number
  outTokens: number
  error: string | null
  isSkipped: boolean
  answer: string | null
}

/** A blind comparison: each strategy keeps its own list from the same start. */
export type Compare = {
  isOn: boolean
  /** What the comparison was run on, when a run names it (TASK_PANE_LABEL). */
  label: string | null
  startedAt: number
  /** Strategy shown as list A, B and C. */
  order: Mode[]
  lists: Record<Mode, Task[]>
  spend: Record<Mode, Spend>
  votes: { at: number; pick: Mode }[]
  isRevealed: boolean
  log: CompareEntry[]
}

/** One visible row of the list, as the pane draws it. */
export type Row = {
  id: string
  depth: number
  text: string
  status: Status
  kids: number
  kidsDone: number
  isCollapsed: boolean
  by: 'agent' | 'user'
  isNew: boolean
}

/** An edit the person made in the pane. */
/** A key the pane held, handed to its list: the terminal gives a docked pane's list no keys of its own. */
export type PressedKey = {
  key: string
  ctrl?: true
  shift?: true
  meta?: true
  /** A paste's text, with key `paste`. */ text?: string
}
export type Press = { seq: number; key: PressedKey | null }

export type Op =
  | { op: 'toggle'; id: string }
  | { op: 'edit'; id: string; text: string }
  | { op: 'delete'; id: string }
  | { op: 'add'; text: string; after: string | null; asChild: boolean }
  | { op: 'up' | 'down' | 'indent' | 'outdent'; id: string }
  | { op: 'collapse'; id: string; value: boolean }
  | { op: 'drop'; id: string; target: string; pos: 'before' | 'after' | 'child' }
  | { op: 'clear' }
  | { op: 'undo' }
  /** Put this task (and its parents) first among the open ones and tell the agent at once. */
  | { op: 'next'; id: string }
  /** Not edits: copy the list as Markdown, send queued edits now, show or hide finished tasks. */
  | { op: 'copy' }
  | { op: 'send' }
  | { op: 'hideDone' }

declare module 'claude-code' {
  interface PluginState {
    'task-pane': { tasks: Shaped<Task[]>; tracker: Shaped<Tracker>; compare: Shaped<Compare>; press: Shaped<Press> }
  }
}
