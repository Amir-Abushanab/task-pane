// The tracker run, in its own detached process so hooks return at once:
// `node tracker.ts <session-id>`. Digests the recent conversation, asks the
// cheap model, merges the answer into the list as it stands when the answer
// comes back (the person may have edited meanwhile), and runs again if another
// run fell due while this one was busy.
import * as fs from 'node:fs'
import {
  digestEvents,
  mergeTracked,
  recordTrack,
  track,
  type AgentEvent,
  type Ask,
  type Session,
} from '@task-pane/core'
import { eventsPath, fillSummary, load, readEvents, update } from '@task-pane/core/node'
import { pickAsk } from './ask.ts'
import type { LoggedEvent } from './handle.ts'
import { codexState, HARNESS, withCodex } from './state.ts'
import { mergeEvents, transcriptMessages } from './transcript.ts'

const MAX_EVENTS = 120
const MAX_RUNS = 3
const LOG_MAX_BYTES = 1024 * 1024
const LOG_KEEP_LINES = 400

/** The conversation for the tracker: the hook log with the transcript's commentary merged in. */
export function gatherEvents(session: string, transcriptPath: string | null, finalReply: string | null): AgentEvent[] {
  const log = readEvents(HARNESS, session, MAX_EVENTS) as LoggedEvent[]
  const since = log.find(e => typeof e.at === 'number')?.at ?? 0
  let events = mergeEvents(log, transcriptMessages(transcriptPath, since))
  // The final reply goes to the tracker on its own: don't show it twice.
  const last = events.at(-1)
  if (finalReply && last?.kind === 'agent' && last.text.trim() === finalReply.trim()) events = events.slice(0, -1)
  return events
}

/** Keeps the event log from growing without end. */
function trimLog(session: string) {
  const file = eventsPath(HARNESS, session)
  try {
    if (fs.statSync(file).size <= LOG_MAX_BYTES) return
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-LOG_KEEP_LINES)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${lines.join('\n')}\n`)
    fs.renameSync(tmp, file)
  } catch {
    // Missing or busy: next time.
  }
}

const sameTasks = (a: Session['tasks'], b: Session['tasks']) => JSON.stringify(a) === JSON.stringify(b)

export async function runTracker(session: string, opt: { ask?: Ask; signal?: AbortSignal } = {}): Promise<void> {
  const ask = opt.ask ?? pickAsk()
  for (let n = 0; n < MAX_RUNS; n++) {
    const before = load(HARNESS, session)
    const st = codexState(before)
    const events = gatherEvents(session, st.transcriptPath, st.finalReply)
    let again = false
    try {
      const r = await track({
        tasks: before.tasks,
        digest: digestEvents(events),
        finalReply: st.finalReply ?? undefined,
        ask,
        isAway: true,
        signal: opt.signal,
      })
      update(HARNESS, session, cur => {
        // Merge onto the list as it is now: the person may have edited it during the call.
        const tasks = !r.answer
          ? cur.tasks
          : sameTasks(cur.tasks, before.tasks)
            ? r.tasks
            : mergeTracked(cur.tasks, r.answer, true)
        let next = recordTrack(cur, { ...r, tasks })
        const cs = codexState(cur)
        again = cs.isRerunWanted
        next = withCodex(next, {
          isRerunWanted: false,
          // A newer final reply arrived meanwhile: leave it for the rerun.
          finalReply: cs.finalReply === st.finalReply ? null : cs.finalReply,
        })
        if (again) next = { ...next, tracker: { ...next.tracker, runningSince: Date.now() } }
        return next
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      update(HARNESS, session, cur =>
        withCodex(recordTrack(cur, { error: msg.slice(0, 500) }), { isRerunWanted: false }),
      )
      return
    }
    if (!again) break
  }
  update(HARNESS, session, cur =>
    cur.tracker.runningSince === null ? cur : { ...cur, tracker: { ...cur.tracker, runningSince: null } },
  )
  trimLog(session)
}

const SELF = import.meta.filename

if (process.argv[1] === SELF && process.argv[2] === '--summary' && process.argv[3]) {
  const session = process.argv[3]
  fillSummary({ harness: HARNESS, session }, pickAsk()).catch(e =>
    console.error(`${new Date().toISOString()} ${session} summary: ${e instanceof Error ? e.stack : e}`),
  )
} else if (process.argv[1] === SELF) {
  const session = process.argv[2]
  if (!session) {
    console.error('usage: tracker.ts <codex-session-id>')
    process.exit(2)
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 150_000)
  runTracker(session, { signal: ac.signal })
    .catch(e => console.error(`${new Date().toISOString()} ${session}: ${e instanceof Error ? e.stack : e}`))
    .finally(() => clearTimeout(timer))
}
