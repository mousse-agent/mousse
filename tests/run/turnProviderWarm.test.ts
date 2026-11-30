import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import { adapterDriver } from '../../src/mms/run/testkit/harness'
import { phase6Daemon, ScriptedAdapter, type Phase6Daemon } from './phase6Fixture'

/**
 * A turn tells its provider it is coming before its setup (folders, lease, recovery, the workspace and its snapshots),
 * so a cold Codex starts its app-server and checks its sign-in alongside, instead of after.
 */

let home: string | undefined
let daemon: Phase6Daemon | undefined
const previousHome = process.env.MOUSSE_HOME

afterEach(async () => {
  await daemon?.stop()
  daemon = undefined
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  home = undefined
})

it('warms the instance a turn will run on before the turn reaches it', async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-turn-warm-'))
  process.env.MOUSSE_HOME = home
  const events: string[] = []
  const adapter = new ScriptedAdapter('codex', CODEX_CAPABILITIES, () => {
    events.push('turn')
    return 'done'
  })
  daemon = phase6Daemon(home, [], { drivers: [adapterDriver(adapter, { runtime: { warm: () => { events.push('warm') } } })] })
  const thread = daemon.store.createThread('Warm')
  daemon.orch.setThreadModelOverride(thread.id, { instanceId: 'codex', llmProvider: 'codex', model: 'gpt-replay' })

  await daemon.orch.send({ content: 'hello', mode: 'agent' }, false, { threadId: thread.id })
  expect(events).toEqual(['warm', 'turn'])
})
