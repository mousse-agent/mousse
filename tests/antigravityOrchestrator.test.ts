import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, type AgentApp } from '@agentclientprotocol/sdk'
import { expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { withBuiltInAgents } from '../src/mms/run/testkit/harness'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { AntigravityProviderService } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { antigravityDriver } from '../src/mms/harness/drivers/antigravity'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../src/mms/run/testkit/acpAgent'
import { ThreadRuntimeManager } from '../src/mms/runtime/ThreadRuntimeManager'
import { phase6Daemon } from './run/phase6Fixture'
import { VERIFICATION_REQUIRED_CODE } from '../src/shared/harness/verification'
import { VERIFICATION_MESSAGE } from './fixtures/agyVerification'

it('persists ACP replies and accepted steer in canonical context and forwards it on the next turn', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-acp-orchestrator-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  withBuiltInAgents(main.providerInstances)
  await main.start()
  try {
    main.settings.set({ provider: { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'account-model' } })
    const inputs: Array<Parameters<AntigravityProviderService['chat']>[0]> = []
    const chat = vi.spyOn(main.antigravity, 'chat').mockImplementation(async (input) => {
      inputs.push(input)
      if (inputs.length === 1) {
        // The turn takes what is offered and reads it at once.
        const read: string[] = []
        const delivery = input.delivery!
        const unregister = delivery.register({
          offer: (batch) => {
            read.push(batch.text)
            input.onSteerRead?.()
            delivery.consumed(batch.token)
          }
        })
        expect(main.orchestrator.steerActiveTurn('accepted guidance', input.threadId, 'local')).toBe(true)
        await vi.waitFor(() => expect(read).toEqual(['accepted guidance']))
        unregister()
      }
      input.onText('ACP answer')
      return 'ACP answer'
    })
    const committed = vi.spyOn(main.antigravity, 'commitConversation')
    const project = main.projects.openProject(workspace)
    const thread = main.threads.createThread('Existing conversation', project.id, workspace)
    await main.orchestrator.send({ content: 'first request', mode: 'agent' }, false, {
      starter: 'local',
      threadId: thread.id
    })
    expect(chat).toHaveBeenCalledOnce()
    const persisted = main.threads.loadThreadData(thread.id)
    const reply = persisted.messages.find((message) => message.role === 'assistant' && message.content === 'ACP answer')
    expect(reply?.id).toBeTruthy()
    expect(committed).toHaveBeenCalledWith(thread.id, reply!.id)
    expect(persisted.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'accepted guidance', steered: true }),
      expect.objectContaining({ role: 'assistant', content: 'ACP answer' })
    ]))
    await main.orchestrator.send({ content: 'second request', mode: 'agent' }, false, { starter: 'local', threadId: thread.id })
    expect(inputs[1]?.history).toContain('first request')
    expect(inputs[1]?.history).toContain('accepted guidance')
    expect(inputs[1]?.history).toContain('ACP answer')
    expect(inputs[1]?.history).not.toContain('second request')
  } finally {
    await main.stop()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  }
})

// What agy 1.5 sends when Google answers 403 VALIDATION_REQUIRED, in the forms and pieces it may come in.
it.each([
  ['alone, with a line break after it', ['\u26A0 Verification Required\n']],
  ['alone, with no space after the sign, in pieces', ['\u26A0Verif', 'ication Required']],
  ['alone, in pieces', ['\u26A0 Verif', 'ication Required']]
])("never keeps agy's verification notice as the thread's reply (%s): the turn fails with what to do", async (_, chunks) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-agy-verify-orch-'))
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const settingsDir = join(home, 'providers', 'antigravity')
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ nativeSignedIn: true, models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }] }))
  const agent = inProcessAgent((app: AgentApp) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-verify-1',
        configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3-pro', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }] }]
      }) as never)
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async (c) => {
        for (const text of chunks)
          await c.client.notify(methods.client.session.update, { sessionId: 'agy-verify-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
        return { stopReason: 'end_turn' as const }
      })
  })
  const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
    connect: agent.connect,
    findUserAgy: () => process.execPath
  })
  const d = phase6Daemon(home, [], { drivers: [antigravityDriver({ builtIn: () => service })] })
  d.orch.setRuntimeManager(new ThreadRuntimeManager())
  d.settings.provider = { ...d.settings.provider, llmProvider: 'antigravity', instanceId: 'antigravity', model: 'gemini-3-pro' }
  try {
    const project = d.projects.openProject(workspace)
    const thread = d.store.createThread('Verification notice', project.id, workspace)
    await d.orch.send({ content: 'what changed?', mode: 'agent' }, false, { starter: 'local', threadId: thread.id, clientRequestId: 'req-verify' })
    const messages = d.orch.getMessages(thread.id)
    // The notice is in no row: not as the reply, nor as the failed turn's incomplete words.
    expect(messages.filter((message) => message.content.includes('Verification Required'))).toEqual([])
    const failure = messages.find((message) => message.role === 'system' && message.error)
    expect(failure?.error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE, message: VERIFICATION_MESSAGE })
  } finally {
    service.stop()
    await d.stop()
    vi.restoreAllMocks()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})
