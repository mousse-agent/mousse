import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInProcessBroker, ensureManagedChrome } from '../../harness'
import { startBenchServer } from '../server'
import { runScriptedTask } from '../scripted'
import type { BenchTask } from '../tasks'
import type { TaskRecord } from '../score'
import { createBenchTools } from './tools'

/**
 * The scripted driver on Mousse's own Chrome: the certified Chrome under the browser worker (in process), driven
 * through the same tool layer a thread agent started outside the window uses. One fresh session per task.
 */
export async function runOwnChromeScripted(tasks: BenchTask[], pagesDir: string): Promise<{ records: TaskRecord[]; browser: string }> {
  const chrome = await ensureManagedChrome()
  if (!chrome.ok) throw new Error(`Mousse's own Chrome is not available: ${chrome.message}`)
  const server = await startBenchServer({ pagesDir })
  const { broker, roots } = await createInProcessBroker()
  const records: TaskRecord[] = []
  try {
    for (const task of tasks) {
      const profileId = randomUUID()
      const { tools, close } = createBenchTools({ profileId, profileRoot: join(roots.profileRoot, `bench-${task.id}`), broker, target: { backend: 'managed-chromium' }, threadId: randomUUID() })
      try {
        records.push(await runScriptedTask(task, tools, server, 'own-chrome'))
      } finally {
        await close().catch(() => undefined)
      }
      process.stdout.write(`own-chrome scripted ${task.id}: ${records.at(-1)!.truthCheck.ok ? 'met' : 'not met'}${records.at(-1)!.falseDone ? ' FALSE DONE' : ''}\n`)
    }
  } finally {
    await broker.close()
    await server.close()
  }
  return { records, browser: `Chrome ${chrome.version}` }
}
