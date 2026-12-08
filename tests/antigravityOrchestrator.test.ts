import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { methods, PROTOCOL_VERSION, type AgentApp } from '@agentclientprotocol/sdk'
import { expect, it, vi } from 'vitest'
import { newId } from '../src/shared/net'
import { MmsRemoteBackend } from '../src/mms/bridge/remote/MmsBackend'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { AntigravityProviderService } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { antigravityDriver } from '../src/mms/harness/drivers/antigravity'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../src/mms/run/testkit/acpAgent'
import { ThreadRuntimeManager } from '../src/mms/runtime/ThreadRuntimeManager'
import { BACKGROUND_SUMMARY } from '../src/shared/agentActivity'
import { phase6Daemon, waitFor } from './run/phase6Fixture'
import { VERIFICATION_REQUIRED_CODE } from '../src/shared/harness/verification'
import { AGY_VERIFICATION_ERROR_TEXT, VERIFY_URL } from './fixtures/agyVerification'

it('persists ACP replies and accepted steer in canonical context and forwards it on the next turn', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-acp-orchestrator-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await main.start()
  try {
    main.settings.set({ provider: { llmProvider: 'antigravity', model: 'account-model' } })
    const inputs: Array<Parameters<AntigravityProviderService['chat']>[0]> = []
    const chat = vi.spyOn(main.antigravity, 'chat').mockImplementation(async (input) => {
      inputs.push(input)
      if (inputs.length === 1) {
        expect(main.orchestrator.steerActiveTurn('accepted guidance', input.threadId)).toBe(true)
        expect(input.drainSteer?.()).toBe('accepted guidance')
        input.onSteer?.('accepted guidance')
      }
      input.onText('ACP answer')
      return 'ACP answer'
    })
    const committed = vi.spyOn(main.antigravity, 'commitConversation')
    const project = main.projects.openProject(workspace)
    const thread = main.threads.createThread('Existing conversation', project.id, workspace)
    await main.orchestrator.send({ content: 'first request', mode: 'agent' }, false, {
      threadId: thread.id
    })
    expect(chat).toHaveBeenCalledOnce()
    expect(committed).toHaveBeenCalledWith(thread.id, expect.stringContaining('ACP answer'))
    const persisted = main.threads.loadThreadData(thread.id)
    expect(persisted.llmContext?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'accepted guidance' }),
      expect.objectContaining({ role: 'assistant', provider: 'antigravity', content: [{ type: 'text', text: 'ACP answer' }] })
    ]))
    await main.orchestrator.send({ content: 'second request', mode: 'agent' }, false, { threadId: thread.id })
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

it('offers Mousse tools to the first Antigravity turn woken by monitor recovery', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-acp-boot-wake-'))
  vi.stubEnv('MOUSSE_HOME', home)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const open = () => MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  let main: MousseMainService | undefined
  try {
    main = await open()
    main.settings.set({ provider: { llmProvider: 'antigravity', model: 'account-model' } })
    const project = main.projects.openProject(workspace)
    const thread = main.threads.createThread('Monitor recovery', project.id, workspace)
    const record = join(main.getProfileHomeDir(), 'monitors.json')
    await main.stop()
    main = undefined
    // A monitor record left on disk by the previous process.
    writeFileSync(record, JSON.stringify({
      version: 1,
      monitors: [{ id: 'bg-test', threadId: thread.id, kind: 'background', description: 'Verify tests' }]
    }))

    main = await open()
    let wake: { threadId: string; prompt: string; tools: string[] } | undefined
    vi.spyOn(main.antigravity, 'chat').mockImplementation(async ({ threadId, prompt, mcp, signal, onText }) => {
      let tools: string[] = []
      if (mcp) {
        const response = await fetch(mcp.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${mcp.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          signal
        })
        const body = await response.json() as { result?: { tools: Array<{ name: string }> } }
        tools = body.result?.tools.map(({ name }) => name) ?? []
      }
      wake = { threadId, prompt, tools }
      onText('Restart notice received')
      return 'Restart notice received'
    })
    // Keep startup in progress until the recovered notice has reached the provider.
    vi.spyOn(main.net, 'start').mockImplementation(async () => {
      await vi.waitFor(() => expect(wake).toBeDefined(), { timeout: 5_000 })
    })
    await main.start()
    expect(wake?.threadId).toBe(thread.id)
    expect(wake?.prompt).toContain('Mousse restarted')
    expect(wake?.tools).toContain('background_run')
  } finally {
    await main?.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('persists tokensUsed and tokensPerSecond in responseMetadata for Antigravity Gemini turns', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-acp-metadata-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await main.start()
  try {
    main.settings.set({ provider: { llmProvider: 'antigravity', model: 'gemini-4-neon' } })
    vi.spyOn(main.antigravity, 'chat').mockImplementation(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      input.onText('Gemini response')
      input.onUsage?.({ input: 2145, output: 20, cacheRead: 8752, cacheWrite: 0, reasoning: 18, totalTokens: 10917, hasOutput: true })
      return 'Gemini response'
    })
    const project = main.projects.openProject(workspace)
    const thread = main.threads.createThread('Gemini metadata check', project.id, workspace)
    await main.orchestrator.send({ content: 'hello', mode: 'agent' }, false, { threadId: thread.id })
    const persisted = main.threads.loadThreadData(thread.id)
    const assistant = persisted.messages.find((message) => message.role === 'assistant' && message.content === 'Gemini response')
    expect(assistant?.responseMetadata?.modelName).toBe('gemini-4-neon')
    expect(assistant?.responseMetadata?.tokensUsed).toBe(10917)
    expect(assistant?.responseMetadata?.tokensPerSecond).toBeGreaterThan(0)
    expect(persisted.llmContext?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: 'assistant',
        provider: 'antigravity',
        usage: expect.objectContaining({ input: 2145, output: 20, cacheRead: 8752, cacheWrite: 0, reasoning: 18, totalTokens: 10917 })
      })
    ]))
  } finally {
    await main.stop()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  }
})

it('keeps Antigravity background work visible and answers a wakeup command under Full access', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-agy-bg-orch-'))
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const settingsDir = join(home, 'providers', 'antigravity')
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(
    join(settingsDir, 'settings.json'),
    JSON.stringify({ nativeSignedIn: true, models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }] })
  )

  let agentClient: {
    notify: (method: string, params: unknown) => Promise<void>
    request: (method: string, params: unknown) => Promise<unknown>
  } | undefined
  const agent = inProcessAgent((app: AgentApp) => {
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'agy-live-1',
        configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3-pro', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }] }]
      }) as never)
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async (c) => {
        agentClient = c.client as unknown as typeof agentClient
        await c.client.notify(methods.client.session.update, {
          sessionId: 'agy-live-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cmd-verify',
            name: 'run_command',
            title: 'Run verify',
            status: 'in_progress',
            rawInput: { CommandLine: 'node scripts/verify.mjs', WaitMsBeforeAsync: 500 }
          }
        } as never)
        await c.client.notify(methods.client.session.update, {
          sessionId: 'agy-live-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sub-research',
            name: 'invoke_subagent',
            title: 'Run invoke_subagent',
            status: 'in_progress',
            rawInput: { Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Inspect docs' }
          }
        } as never)
        await c.client.notify(methods.client.session.update, {
          sessionId: 'agy-live-1',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub-research', status: 'completed' }
        })
        await c.client.notify(methods.client.session.update, {
          sessionId: 'agy-live-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Verification is running in the background...' } }
        })
        await c.client.notify(methods.client.session.update, {
          sessionId: 'agy-live-1',
          update: { sessionUpdate: 'usage_update', size: 100000, used: 1000 } as never
        })
        return { stopReason: 'end_turn' as const }
      })
  })

  const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
    connect: agent.connect,
    findUserAgy: () => process.execPath
  })
  const d = phase6Daemon(home, [], { drivers: [antigravityDriver({ builtIn: () => service })] })
  const manager = new ThreadRuntimeManager()
  d.orch.setRuntimeManager(manager)
  d.settings.provider = { ...d.settings.provider, llmProvider: 'antigravity', instanceId: 'antigravity', model: 'gemini-3-pro' }

  try {
    const project = d.projects.openProject(workspace)
    const thread = d.store.createThread('Investigate Gemini metadata tokens', project.id, workspace)
    d.store.updateThreadMeta(thread.id, { permissionMode: 'full' })
    await d.orch.send({ content: 'verify and research', mode: 'agent' }, false, { threadId: thread.id, clientRequestId: 'req-1' })

    // After Turn 1 settles with open run_command + launched invoke_subagent, sidebar state must be Waiting (not Done!).
    await waitFor(() => manager.getActivitySnapshot()[thread.id] === 'waiting', 'thread activity enters waiting')
    expect(manager.waitsOnWork(thread.id)).toBe(true)

    const duringWait = d.orch.getMessages(thread.id)
    expect(duringWait.find((m) => m.activity?.callId === 'cmd-verify')?.activity).toMatchObject({
      kind: 'command',
      status: 'done',
      summary: BACKGROUND_SUMMARY
    })
    expect(duringWait.find((m) => m.activity?.callId === 'sub-research')?.activity).toMatchObject({
      kind: 'subagent',
      status: 'done',
      background: true,
      summary: BACKGROUND_SUMMARY
    })

    // Background command finishes out-of-turn: row updates in place while thread stays Waiting.
    await agentClient!.notify(methods.client.session.update, {
      sessionId: 'agy-live-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-verify',
        status: 'completed',
        rawOutput: { output: 'All tests passed' }
      }
    })
    await waitFor(
      () => d.orch.getMessages(thread.id).find((m) => m.activity?.callId === 'cmd-verify')?.activity?.summary === 'All tests passed',
      'background command row updates on completion'
    )
    expect(manager.getActivitySnapshot()[thread.id]).toBe('waiting')

    // The wake can ask for permission before sending any text or tool notification.
    const permission = await agentClient!.request(methods.client.session.requestPermission, {
      sessionId: 'agy-live-1',
      toolCall: { toolCallId: 'cmd-follow-up', title: 'Check verification result', kind: 'execute' },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' }
      ]
    })
    expect(permission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })

    await agentClient!.notify(methods.client.session.update, {
      sessionId: 'agy-live-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Verification passed and research is complete.' } }
    })
    await agentClient!.notify(methods.client.session.update, {
      sessionId: 'agy-live-1',
      update: { sessionUpdate: 'usage_update', size: 100000, used: 2000 } as never
    })

    // Continuation finishes -> reply persisted, subagent settled, backgroundWork cleared, thread no longer Waiting!
    await waitFor(
      () => d.orch.getMessages(thread.id).some((m) => m.role === 'assistant' && m.content.includes('Verification passed and research is complete.')),
      'continuation reply persisted'
    )
    await waitFor(() => manager.waitsOnWork(thread.id) === false, 'backgroundWork cleared after continuation')
    expect(manager.getActivitySnapshot()[thread.id]).toBe('completed')

    const afterDone = d.orch.getMessages(thread.id)
    expect(afterDone.find((m) => m.activity?.callId === 'sub-research')?.activity).toMatchObject({
      kind: 'subagent',
      status: 'done',
      summary: 'Finished'
    })
  } finally {
    service.stop()
    await d.stop()
    vi.restoreAllMocks()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})

it('replies in a No Project Antigravity thread started from another computer', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-acp-standalone-'))
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  await main.start()
  try {
    main.settings.set({ provider: { llmProvider: 'antigravity', model: 'gemini-4-neon' } })
    const seenCwds: string[] = []
    vi.spyOn(main.antigravity, 'chat').mockImplementation(async (input) => {
      seenCwds.push(input.cwd)
      input.onText(`reply ${seenCwds.length}`)
      return `reply ${seenCwds.length}`
    })
    const remote = new MmsRemoteBackend(main)
    const caller = { node: newId('node') }
    const { thread } = await remote.execute('threads.create', { name: 'Yo', started: true }, caller) as { thread: { id: string } }
    expect(main.threads.getThread(thread.id)?.startedFrom?.node).toBe(caller.node)
    const control = { signal: new AbortController().signal, drainSteer: () => undefined, onAccepted: vi.fn() }
    expect(await remote.run(thread.id, 'yo', control)).toMatchObject({ text: 'reply 1', silent: false })
    expect(await remote.run(thread.id, 'follow up', control)).toMatchObject({ text: 'reply 2', silent: false })

    expect(seenCwds).toHaveLength(2)
    expect(seenCwds[0]).toBe(seenCwds[1])
    expect(statSync(seenCwds[0]!).isDirectory()).toBe(true)
    expect(relative(home, seenCwds[0]!).startsWith('..')).toBe(false)
    const other = main.threads.createThread('Other')
    expect(main.harness.standaloneWorkspace('antigravity', other.id)).not.toBe(seenCwds[0])
    const persisted = main.threads.loadThreadData(thread.id)
    expect(persisted.messages.filter((message) => message.role === 'assistant').map((message) => message.content)).toEqual(['reply 1', 'reply 2'])
  } finally {
    await main.stop()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  }
})

it('shows Antigravity’s live context window and ignores samples from other sessions or runs', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-agy-context-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const settingsDir = join(home, 'providers', 'antigravity')
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({
    nativeSignedIn: true, models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }]
  }))

  const firstSampleSent = Promise.withResolvers<void>()
  const finishFirst = Promise.withResolvers<void>()
  const nextPromptStarted = Promise.withResolvers<void>()
  const finishNext = Promise.withResolvers<void>()
  let promptCount = 0
  const sessionId = 'agy-context-session'
  const agent = inProcessAgent((app) => {
    app.onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId,
        configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3-pro', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }] }]
      }))
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async ({ client, params }) => {
        const notify = (update: Record<string, unknown>, id = params.sessionId) =>
          client.notify(methods.client.session.update, { sessionId: id, update } as never)
        if (++promptCount === 1) {
          // Observed on agy 1.5.22. This sample arrives separately from PromptResponse.usage.
          await notify({ sessionUpdate: 'usage_update', used: 10_406, size: 1_048_576 })
          firstSampleSent.resolve()
          await finishFirst.promise
          await notify({ sessionUpdate: 'usage_update', used: 900_000, size: 1_048_576 }, 'older-agy-session')
          await notify({ sessionUpdate: 'usage_update', used: 500, size: 0 })
        } else {
          nextPromptStarted.resolve()
          await finishNext.promise
        }
        await notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
        return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } }
      })
  })
  const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
    connect: agent.connect, findUserAgy: () => process.execPath
  })
  const d = phase6Daemon(home, [], { drivers: [antigravityDriver({ builtIn: () => service })] })
  d.settings.provider = { ...d.settings.provider, llmProvider: 'antigravity', instanceId: 'antigravity', model: 'gemini-3-pro' }
  const pending: Promise<unknown>[] = []
  try {
    const project = d.projects.openProject(workspace)
    const thread = d.store.createThread('Antigravity context', project.id, workspace)
    const usage = () => d.orch.getContextUsage({ draftInput: 'An unsent draft', mode: 'agent' }, thread.id)
    const send = (content: string) => {
      const turn = d.orch.send({ content, mode: 'agent' }, false, { threadId: thread.id })
      pending.push(turn)
      return turn
    }

    expect(await usage()).toMatchObject({ used: 0, limit: 0 })
    const first = send('Hello')
    await Promise.race([firstSampleSent.promise, first])
    await vi.waitFor(async () => {
      expect(await usage()).toMatchObject({ used: 10_406, limit: 1_048_576, percent: 1, source: 'measured' })
    })
    finishFirst.resolve()
    await first
    expect(await usage()).toMatchObject({ used: 10_406, limit: 1_048_576, source: 'measured' })
    expect(d.orch.getMessages(thread.id).find((message) => message.role === 'assistant')?.responseMetadata?.tokensUsed).toBe(55)

    d.orch.setThreadModelOverride(thread.id, { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'other-model' })
    expect(await usage()).toMatchObject({ used: 0, limit: 0, modelName: 'other-model' })
    d.orch.setThreadModelOverride(thread.id, undefined)
    expect(await usage()).toMatchObject({ used: 10_406, limit: 1_048_576 })
    // Undo changes the history the reading measured: it is no longer shown.
    d.orch.restoreConversationBoundary(thread.id, d.orch.getMessages(thread.id).length, { messageIndex: 0, activeStartIndex: 0 } as never)
    expect(await usage()).toMatchObject({ used: 0, limit: 0 })

    const next = send('Again')
    await Promise.race([nextPromptStarted.promise, next])
    expect(promptCount).toBe(2)
    expect(await usage()).toMatchObject({ used: 0, limit: 0 })
    finishNext.resolve()
    await next
    expect(await usage()).toMatchObject({ used: 0, limit: 0 })
  } finally {
    finishFirst.resolve()
    finishNext.resolve()
    await Promise.allSettled(pending)
    service.stop()
    await d.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

// What agy 1.5 sends when Google answers 403 VALIDATION_REQUIRED, in the forms and pieces it may come in.
it.each([
  ['after a few words, in pieces', ['Reading the repository.\n\n', '\u26A0 Verif', 'ication Required']],
  ['alone, with a line break after it', ['\u26A0 Verification Required\n']],
  ['alone, with no space after the sign, in pieces', ['\u26A0Verif', 'ication Required']],
  ['after a few words, with no space and a line break of its own', ['Reading the repository.\n\n', '\u26A0Verification Required', '\n']]
])("never keeps agy's verification notice as the thread's reply (%s): the turn's error offers Google's verify page", async (_, chunks) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-agy-verify-orch-'))
  const previousHome = process.env.MOUSSE_HOME
  process.env.MOUSSE_HOME = home
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const settingsDir = join(home, 'providers', 'antigravity')
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ nativeSignedIn: true, models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }] }))
  // What agy 1.5 sends when Google answers 403 VALIDATION_REQUIRED: a few words, then its notice, with a normal end.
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
  // The error agy saved for the session, as its connection reads it (`AcpConnection.nativeError`).
  const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
    connect: (request) => Object.assign(agent.connect(request), { nativeError: () => AGY_VERIFICATION_ERROR_TEXT }),
    findUserAgy: () => process.execPath
  })
  const d = phase6Daemon(home, [], { drivers: [antigravityDriver({ builtIn: () => service })] })
  d.orch.setRuntimeManager(new ThreadRuntimeManager())
  d.settings.provider = { ...d.settings.provider, llmProvider: 'antigravity', instanceId: 'antigravity', model: 'gemini-3-pro' }
  try {
    const project = d.projects.openProject(workspace)
    const thread = d.store.createThread('Verify account', project.id, workspace)
    await d.orch.send({ content: 'what changed?', mode: 'agent' }, false, { threadId: thread.id, clientRequestId: 'req-verify' })
    const messages = d.orch.getMessages(thread.id)
    // The notice is in no row: not as the reply, nor as the failed turn's incomplete words.
    expect(messages.filter((message) => message.content.includes('Verification Required'))).toEqual([])
    if (chunks[0]!.startsWith('Reading')) expect(messages.some((message) => message.role === 'assistant' && message.content.includes('Reading the repository.'))).toBe(true)
    const failure = messages.find((message) => message.role === 'system' && message.error)
    expect(failure?.error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE, details: { verifyUrl: VERIFY_URL } })
    // The link is the error's Verify account, never its words.
    expect(failure?.content).not.toContain('accounts.google.com')
    expect(failure?.error?.message).not.toContain('accounts.google.com')
  } finally {
    service.stop()
    await d.stop()
    vi.restoreAllMocks()
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})
