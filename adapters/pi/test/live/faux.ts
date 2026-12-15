// A scripted provider for the live check: pi runs for real (TUI, extension
// loading, events, session files) with no credentials and no model spend.
// "faux/faux-large" plays the agent; "faux/faux-mini" answers the tracker.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'

type Msg = { role: string; content: unknown }
const text = (m: Msg | undefined) =>
  !m
    ? ''
    : typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((b: any) => b.text ?? '').join('')
        : ''

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'faux-large', cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
      { id: 'faux-mini', cost: { input: 0.1, output: 0.4, cacheRead: 0, cacheWrite: 0 } },
    ],
    tokensPerSecond: 400,
  })
  let trackerCalls = 0
  const step = (context: { messages: Msg[] }, _o: unknown, _s: unknown, model: { id: string }) => {
    const msgs = context.messages
    const lastUser = [...msgs].reverse().find(m => m.role === 'user')
    if (model.id === 'faux-mini' || text(lastUser).includes('You keep the task list')) {
      trackerCalls++
      const prompt = text(lastUser)
      const ids = [...prompt.matchAll(/^(t\w+) \| /gm)].map(m => m[1])
      // First run: the plan. Later runs: everything on the list is done.
      if (!ids.length)
        return fauxAssistantMessage(
          '{"add":[{"ref":"a","text":"Write the greeting script","status":"active"},{"ref":"b","text":"Run it once"}],"status":{},"remove":[]}',
        )
      return fauxAssistantMessage(`{"add":[],"status":{${ids.map(id => `"${id}":"done"`).join(',')}},"remove":[]}`)
    }
    const results = msgs.filter(m => m.role === 'toolResult').length
    const notes = msgs.filter(m => text(m).includes('edited your task list')).length
    if (results === 0)
      return fauxAssistantMessage([
        fauxText('Writing the script.'),
        fauxToolCall('bash', { command: 'sleep 3; echo step-one' }),
      ])
    if (results === 1)
      return fauxAssistantMessage([
        fauxText('Running it.'),
        fauxToolCall('bash', { command: 'sleep 3; echo step-two' }),
      ])
    return fauxAssistantMessage(`Done. I saw ${notes} task-list note${notes === 1 ? '' : 's'}.`)
  }
  faux.setResponses(Array.from({ length: 200 }, () => step as never))
  pi.registerProvider(faux.provider as never)
  pi.registerCommand('faux-stats', {
    description: 'live check: how many tracker calls the faux provider answered',
    handler: async (_a, ctx) => ctx.ui.notify(`tracker calls: ${trackerCalls}`, 'info'),
  })
}
