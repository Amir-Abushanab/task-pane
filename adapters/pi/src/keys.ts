// Terminal input, as pi's TUI hands it to a focused component, read as one of
// core's pane actions. pi-tui parses the bytes; core owns the bindings.
import { decodePrintableKey, parseKey } from '@earendil-works/pi-tui'
import { KEY_ACTIONS, keyMap, keyMatches, type KeyAction } from '@task-pane/core'

export type Pressed = { key: string; ctrl?: boolean; shift?: boolean; meta?: boolean }

const NAMES: Record<string, string> = { pageUp: 'pageup', pageDown: 'pagedown', esc: 'escape', return: 'enter' }
const ARROWS = new Set(['up', 'down', 'left', 'right'])

/** One key press in the shape core's `keyMatches` reads, or null when it isn't one. */
export function readKey(data: string): Pressed | null {
  let id = parseKey(data)
  // Some terminals send Option+arrow as ESC then the arrow.
  if (!id && data.startsWith('\x1b\x1b')) {
    const inner = parseKey(data.slice(1))
    if (inner && ARROWS.has(inner)) id = `alt+${inner}`
  }
  if (!id) {
    const ch = decodePrintableKey(data)
    if (ch) id = ch === ' ' ? 'space' : ch
  }
  if (!id) return null
  // "+" itself, alone or with modifiers ("shift++").
  const plus = id === '+' || id.endsWith('++')
  const parts = plus ? [...id.slice(0, -2).split('+').filter(Boolean), '+'] : id.split('+')
  let key = parts.pop() ?? ''
  const mods = new Set(parts)
  key = NAMES[key] ?? key
  const shift = mods.has('shift') || (key.length === 1 && key !== key.toLowerCase())
  if (key.length === 1 && shift) key = key.toUpperCase()
  return { key, ctrl: mods.has('ctrl'), shift, meta: mods.has('alt') }
}

/** The pane action a key press does, with core's default bindings (or the person's overrides). */
export function actionFor(data: string, overrides: Readonly<Record<string, readonly string[]>> = {}): KeyAction | null {
  const k = readKey(data)
  if (!k) return null
  const map = keyMap(overrides)
  for (const a of Object.keys(KEY_ACTIONS) as KeyAction[]) {
    if (map[a].some(spec => !spec.includes(' ') && keyMatches(spec, k))) return a
  }
  return null
}

export const isEscape = (data: string) => {
  const id = parseKey(data)
  return id === 'escape' || id === 'ctrl+c' || id === 'ctrl+['
}
