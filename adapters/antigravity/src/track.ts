// One tracker run, in its own detached process: digest the conversation, ask
// the side model, merge its answer into the list as it is *now* (the person may
// have edited it while the model thought), and release `runningSince`.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  digestEvents,
  markNew,
  mergeSync,
  newId,
  parseSync,
  recordTrack,
  syncPrompt,
  type AgentEvent,
  type Ask,
} from '@task-pane/core'
import { home, load, readEvents, update } from '@task-pane/core/node'
import { TRACKER_ENV } from './ask.ts'
import { HARNESS, type TrackRequest } from './hook.ts'
import { readTranscript } from './transcript.ts'

/**
 * The events the tracker reads: Antigravity's transcript when it can be read
 * (it has the agent's words between tool calls), else our own hook log.
 */
export function trackerEvents(
  session: string,
  transcriptPath: string | null,
): { events: AgentEvent[]; finalReply: string | null } {
  const t = readTranscript(transcriptPath)
  if (t.events.length) return { events: t.events.slice(-200), finalReply: t.finalReply }
  const events = readEvents(HARNESS, session, 200)
  const last = events.at(-1)
  return { events, finalReply: last?.kind === 'agent' ? last.text : null }
}

export async function runTracker(r: TrackRequest, ask: Ask): Promise<void> {
  try {
    const before = load(HARNESS, r.session)
    const { events, finalReply } = trackerEvents(r.session, r.transcriptPath)
    const prompt = syncPrompt(before.tasks, r.isTurnEnd ? (finalReply ?? undefined) : undefined, digestEvents(events))
    const a = await ask(prompt)
    const answer = parseSync(a.text)
    const usage = { inTokens: a.inTokens ?? 0, outTokens: a.outTokens ?? 0, model: a.model ?? null }
    update(HARNESS, r.session, s => {
      // Merge onto the list as it is now, not as it was when we asked.
      const tasks = answer ? markNew(s.tasks, mergeSync(s.tasks, answer, newId), false) : s.tasks
      return recordTrack(s, {
        tasks,
        isChanged: JSON.stringify(tasks) !== JSON.stringify(s.tasks),
        isUnreadable: !answer,
        answer,
        usage,
      })
    })
  } catch (e) {
    update(HARNESS, r.session, s => recordTrack(s, { error: (e as Error).message.slice(0, 300) }))
  }
}

export const logPath = () => path.join(home(), 'antigravity', 'tracker.log')

/** Starts `cli.ts track` detached, so the hook returns at once. */
export function spawnTracker(
  r: TrackRequest,
  cli = path.join(import.meta.dirname, `cli${path.extname(import.meta.filename)}`),
) {
  const log = logPath()
  fs.mkdirSync(path.dirname(log), { recursive: true })
  try {
    if (fs.statSync(log).size > 512_000) fs.truncateSync(log, 0)
  } catch {
    // No log yet.
  }
  const fd = fs.openSync(log, 'a')
  const args = [
    cli,
    'track',
    r.session,
    ...(r.transcriptPath ? ['--transcript', r.transcriptPath] : []),
    ...(r.isTurnEnd ? ['--turn-end'] : []),
    ...(r.isSummary ? ['--summary'] : []),
  ]
  const p = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, [TRACKER_ENV]: '1' },
  })
  p.unref()
  fs.closeSync(fd)
}
