import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { withBuiltInAgents } from '../src/mms/run/testkit/harness'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'

describe('a turn whose notes come before its tool calls', () => {
  let home: string
  let main: MousseMainService
  beforeAll(async () => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-claude-notes-'))
    vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
    main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    withBuiltInAgents(main.providerInstances)
    await main.start()
    main.settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' } })
  })
  afterAll(async () => {
    try { await main?.stop() }
    finally {
      vi.restoreAllMocks()
      rmSync(home, { recursive: true, force: true })
    }
  })

  /** The turn's rows after the user's: replies by their text, timeline rows by their kind. */
  const rows = (threadId: string) =>
    (main.threads.loadThreadData(threadId).messages ?? [])
      .filter((message) => message.role !== 'user')
      .map((message) => (message.role === 'assistant' && !message.kind ? message.content : message.kind))

  it('marks the last note incomplete when the turn stops during a call, without repeating it', async () => {
    const thread = main.threads.createThread('Stopped during a call')
    vi.spyOn(main.claudeSubscription, 'chat').mockImplementation(async (input) => {
      input.onText('Running the build.')
      input.onTool?.({ phase: 'start', callId: 'build', title: 'Bash', toolName: 'Bash' })
      expect(main.orchestrator.abortActiveTurn(thread.id)).toBe(true)
      throw new Error('aborted')
    })
    await main.orchestrator.send({ content: 'Build it', mode: 'agent' }, false, { threadId: thread.id })
    const replies = (main.threads.loadThreadData(thread.id).messages ?? []).filter((message) => message.role === 'assistant' && !message.kind)
    expect(replies).toEqual([expect.objectContaining({ content: 'Running the build.', incomplete: true })])
  })
})
