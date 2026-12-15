// Raw terminal input to key presses: arrows with modifiers, Home/End, Delete,
// Shift+Tab, Alt+key, Ctrl+key, SGR mouse, focus reports and bracketed paste.

export type Press = { key: string; ctrl?: true; shift?: true; meta?: true }
export type Mouse = { type: 'mouse'; button: number; x: number; y: number; isDown: boolean; isWheel: boolean }
export type Input =
  | ({ type: 'key' } & Press)
  | Mouse
  | { type: 'focus'; isIn: boolean }
  | { type: 'paste'; text: string }

const ARROWS: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' }
const TILDE: Record<string, string> = {
  '1': 'home',
  '7': 'home',
  '4': 'end',
  '8': 'end',
  '3': 'delete',
  '5': 'pageup',
  '6': 'pagedown',
  '2': 'insert',
}

/** xterm modifier parameter (1 + bits: 1 shift, 2 alt, 4 ctrl, 8 meta) onto a press. */
function mods(p: Press, m: number): Press {
  const b = m - 1
  const out: Press = { ...p }
  if (b & 1) out.shift = true
  if (b & 2 || b & 8) out.meta = true
  if (b & 4) out.ctrl = true
  return out
}

const key = (k: string, extra: Partial<Press> = {}): Input => ({ type: 'key', key: k, ...extra }) as Input

/** Splits one chunk of input into presses. Anything unknown is dropped. */
export function decode(s: string): Input[] {
  const out: Input[] = []
  let i = 0
  while (i < s.length) {
    const rest = s.slice(i)
    if (rest.startsWith('\x1b[200~')) {
      const end = rest.indexOf('\x1b[201~')
      const text = end < 0 ? rest.slice(6) : rest.slice(6, end)
      out.push({ type: 'paste', text })
      i += end < 0 ? rest.length : end + 6
      continue
    }
    let m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest)
    if (m) {
      const b = Number(m[1])
      out.push({
        type: 'mouse',
        button: b & 3,
        x: Number(m[2]),
        y: Number(m[3]),
        isDown: m[4] === 'M',
        isWheel: (b & 64) !== 0,
      })
      i += m[0].length
      continue
    }
    if (rest.startsWith('\x1b[I') || rest.startsWith('\x1b[O')) {
      out.push({ type: 'focus', isIn: rest[2] === 'I' })
      i += 3
      continue
    }
    // Alt as an ESC prefix before a sequence (iTerm "Option as Meta").
    const alt = rest.startsWith('\x1b\x1b[') || rest.startsWith('\x1b\x1bO')
    const seq = alt ? rest.slice(1) : rest
    m = /^\x1b\[(?:1;(\d+))?([ABCDHF])/.exec(seq) ?? /^\x1bO([ABCDHF])/.exec(seq)
    if (m) {
      const letter = m[2] ?? m[1] ?? 'A'
      let p: Press = { key: ARROWS[letter] ?? 'up' }
      if (m[2] && m[1]) p = mods(p, Number(m[1]))
      if (alt) p.meta = true
      out.push({ type: 'key', ...p })
      i += m[0].length + (alt ? 1 : 0)
      continue
    }
    m = /^\x1b\[(\d+)(?:;(\d+))?~/.exec(seq)
    if (m) {
      let p: Press = { key: TILDE[m[1] ?? ''] ?? 'unknown' }
      if (m[2]) p = mods(p, Number(m[2]))
      if (alt) p.meta = true
      if (p.key !== 'unknown') out.push({ type: 'key', ...p })
      i += m[0].length + (alt ? 1 : 0)
      continue
    }
    if (rest.startsWith('\x1b[Z')) {
      out.push(key('tab', { shift: true }))
      i += 3
      continue
    }
    if (rest.startsWith('\x1b[')) {
      // An unknown CSI sequence: skip to its final byte.
      const f = /^\x1b\[[0-9;?<>=]*[ -/]*[@-~]/.exec(rest)
      i += f ? f[0].length : 2
      continue
    }
    const c = rest[0] ?? ''
    const code = c.charCodeAt(0)
    if (c === '\x1b') {
      const nx = rest[1]
      if (nx === undefined) {
        out.push(key('escape'))
        i += 1
      } else if (nx === '\x7f' || nx === '\b') {
        out.push(key('backspace', { meta: true }))
        i += 2
      } else if (nx === '\r') {
        out.push(key('enter', { meta: true }))
        i += 2
      } else {
        out.push(key(nx, { meta: true }))
        i += 2
      }
      continue
    }
    if (c === '\r' || c === '\n') out.push(key('enter'))
    else if (c === '\t') out.push(key('tab'))
    else if (c === '\x7f' || c === '\b') out.push(key('backspace'))
    else if (c === ' ') out.push(key('space'))
    else if (code === 0x1f) out.push(key('_', { ctrl: true }))
    else if (code > 0 && code < 27) out.push(key(String.fromCharCode(code + 96), { ctrl: true }))
    else if (code >= 32) {
      const ch = String.fromCodePoint(rest.codePointAt(0) ?? 32)
      out.push(ch.length === 1 && ch !== ch.toLowerCase() ? key(ch, { shift: true }) : key(ch))
      i += ch.length
      continue
    }
    i += 1
  }
  return out
}

/** A line editor for adding and renaming tasks. */
export type Line = { text: string; cur: number }

export function editLine(l: Line, p: Press): Line | 'submit' | 'cancel' | null {
  const { text, cur } = l
  const wordLeft = () => {
    let i = cur
    while (i > 0 && text[i - 1] === ' ') i--
    while (i > 0 && text[i - 1] !== ' ') i--
    return i
  }
  const wordRight = () => {
    let i = cur
    while (i < text.length && text[i] === ' ') i++
    while (i < text.length && text[i] !== ' ') i++
    return i
  }
  if (p.key === 'enter') return 'submit'
  if (p.key === 'escape') return 'cancel'
  if (p.ctrl) {
    if (p.key === 'a') return { text, cur: 0 }
    if (p.key === 'e') return { text, cur: text.length }
    if (p.key === 'u') return { text: text.slice(cur), cur: 0 }
    if (p.key === 'k') return { text: text.slice(0, cur), cur }
    if (p.key === 'w') return { text: text.slice(0, wordLeft()) + text.slice(cur), cur: wordLeft() }
    if (p.key === 'left') return { text, cur: wordLeft() }
    if (p.key === 'right') return { text, cur: wordRight() }
    return null
  }
  if (p.key === 'left') return { text, cur: p.meta ? wordLeft() : Math.max(0, cur - 1) }
  if (p.key === 'right') return { text, cur: p.meta ? wordRight() : Math.min(text.length, cur + 1) }
  if (p.meta && (p.key === 'b' || p.key === 'f')) return { text, cur: p.key === 'b' ? wordLeft() : wordRight() }
  if (p.key === 'home') return { text, cur: 0 }
  if (p.key === 'end') return { text, cur: text.length }
  if (p.key === 'backspace') {
    if (p.meta) return { text: text.slice(0, wordLeft()) + text.slice(cur), cur: wordLeft() }
    return cur ? { text: text.slice(0, cur - 1) + text.slice(cur), cur: cur - 1 } : l
  }
  if (p.key === 'delete') return { text: text.slice(0, cur) + text.slice(cur + 1), cur }
  if (p.meta) return null
  const ch = p.key === 'space' ? ' ' : p.key
  if ([...ch].length !== 1) return null
  return { text: text.slice(0, cur) + ch + text.slice(cur), cur: cur + ch.length }
}

/** Pasted text into the line: one line, no control characters. */
export function pasteLine(l: Line, s: string): Line {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '')
  return { text: l.text.slice(0, l.cur) + t + l.text.slice(l.cur), cur: l.cur + t.length }
}
