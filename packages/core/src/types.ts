// The shapes every adapter shares. Plain data: they cross files, processes and harnesses.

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

/** One visible row of the list, as a pane draws it. */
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

/** An edit the person made in a pane, or a pane command. */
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
