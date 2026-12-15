// The command every task-pane hook runs (see hook-main.ts). This shim only turns
// on Node's compile cache before loading the rest: it halves the start-up time,
// and every tool call waits on this process.
import * as module from 'node:module'

module.enableCompileCache?.()
await import('./hook-main.ts')
