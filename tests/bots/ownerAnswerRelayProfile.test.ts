/**
 * Owner answers a bot relays (docs/plans/owner-answer-relay.md) through the real profile: `MmsProfileServices` wires the
 * bot engine and the orchestrator together (`setBotThreads` with its `ownerReplies`, `ownerRelayQuestion`,
 * `forgetOwnerRelays`, the memory admin's Forget, and the question service's `cleared`), with the real `bots.db`, run
 * engine and thread store. No provider runs: the chat turn's run is moved by hand, and the bubble is posted as the turn's
 * reply posts it.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import type { BotStore } from '../../src/mms/bots/store/BotStore'
import { RunCounters } from '../../src/mms/harness/budget'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../../src/mms/providers/ProviderAuthService'
import type { McpCallRequest } from '../../src/mms/run/mcp/appTools'
import type { BotDefinition } from '../../src/shared/bots/personal/definition'
import { BOT_THREAD_ACT_TOOLS, BOT_THREAD_READ_TOOLS, BOT_THREADS_PERMISSION } from '../../src/shared/bots/personal/manifest'
import type { OwnerRelaySource } from '../../src/shared/ownerRelay'
import type { UserQuestion } from '../../src/shared/types'
import { appTurn } from '../run/appToolsFixture'

vi.setConfig({ testTimeout: 90_000 })

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const OWNER_TEXT = '  Use the\n\n  staging\tdb,   not prod.  \n'
const DB: UserQuestion = { id: 'db', prompt: 'Which database?', options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }] }
const BOT = 'relay-bot'

async function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-owner-relay-profile-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  const services = new MmsProfileServices(
    MousseConfigStore.load(home),
    { homeDir: home, repoRoot: home, headless: true, requireOwnership: false },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID(), allowLegacyProjectData: false }
  )
  cleanup.push(() => services.stop())
  vi.spyOn(services.harness, 'checkPolicy').mockReturnValue({ ok: true })
  vi.spyOn(services.harness, 'nativeToolNames').mockReturnValue({ ok: true, names: [] })
  cleanup.push(() => vi.restoreAllMocks())
  const bots = services.personalBots!
  const host = (bots as unknown as { host: BotEngineHost }).host
  host.models = { resolve: async () => ({ selection: { instanceId: 'pi:test', model: 'test' } }), markLimited: () => {} }
  const definition: BotDefinition = {
    format: 2, id: BOT, name: 'Relay bot', description: 'test', look: { colour: 'coral', accessory: 'none' },
    owner: { kind: 'person', id: 'self' }, placement: { kind: 'this_computer' }, role: 'test',
    main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto', depth: 'normal' } },
    context: [], triggers: { manual: true },
    permissions: { tools: [], appTools: [BOT_THREADS_PERMISSION], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
  }
  const draft = bots.save(definition)
  bots.publish(BOT, draft.draftHash)
  bots.approve(BOT, botManifestDigest(definition.permissions))
  const store = (services as unknown as { botStore: BotStore }).botStore
  const chatHome = store.registry(BOT)!.homeThreadId!
  // A thread the bot started, asking with question_ask (the same request its MCP tool makes: it takes a relay).
  const job = services.threads.createThread('Fix login', undefined, undefined, { started: true, createdByThreadId: chatHome, startedByBot: { botId: BOT, name: 'Relay bot' } })
  const ask = () => {
    let source: Record<string, OwnerRelaySource> | undefined
    const answered = services.questions.requestAnswers([DB], job.id, { onOwnerRelay: (sources) => { source = sources } })
    const requestId = services.questions.listPendingForThread(job.id).at(-1)!.requestId
    return { requestId, answered, source: () => source }
  }
  /** The owner writes in the chat; the chat activation their message is in, with its run moved to running by hand. */
  const ownerWrites = async (text: string, key: string, replyTo?: string) => {
    const { message } = await bots.service.chatSend({ botId: BOT, text, clientRequestId: key, ...(replyTo ? { replyTo } : {}) })
    const row = store.message(message.id)!
    const activation = store.activation(row.activationId!)!
    await vi.waitFor(() => expect(store.dispatch(activation.id, 1)?.runId).toBeTruthy())
    const runId = store.dispatch(activation.id, 1)!.runId!
    const run = services.runEngine.getRun(runId)!
    if (run.status === 'queued') services.runEngine.markStarting(runId)
    if (services.runEngine.getRun(runId)!.status === 'starting') services.runEngine.markRunning(runId)
    const threadId = services.runEngine.getRun(runId)!.threadId
    services.orchestrator.appToolTurns.register(appTurn({
      threadId, runId,
      bot: createBotAuthority({
        activationId: activation.id, role: 'activation',
        permissions: { tools: [], appTools: [...BOT_THREAD_READ_TOOLS, ...BOT_THREAD_ACT_TOOLS], mcp: [], skills: [], workspace: null },
        waiting: () => false, counters: new RunCounters(), time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
      })
    }))
    return { message: store.message(message.id)!, activation, runId, threadId }
  }
  /** The chat turn ends, as its run ending ends it: the owner's next message starts a turn of its own. */
  const end = async (turn: { activation: { id: string }; runId: string }) => {
    services.runEngine.markTerminal(turn.runId, 'completed')
    await vi.waitFor(() => expect(store.activation(turn.activation.id)!.status).not.toBe('running'))
  }
  /** The chat turn shows the thread's question; its bubble posted as the turn's reply posts it, and the turn ends. */
  const show = async (turn: { activation: { id: string }; runId: string }, requestId: string) => {
    const activationId = turn.activation.id
    const shown = bots.askThreadQuestion(BOT, activationId, requestId)
    expect(shown).toMatchObject({ asked: true })
    const questionId = shown.questionIds![0]!
    const question = store.question(questionId)!
    const bubble = bots.chat.post({ botId: BOT, author: 'bot', kind: 'text', text: question.spec.question, questionId, activationId, lane: 'chat' })
    await end(turn)
    return { questionId, bubble }
  }
  const call = (name: string, args: Record<string, unknown>, threadId: string, runId: string) => {
    const request: McpCallRequest = {
      credential: { threadId, runId, provider: 'codex', accessLevel: 'manage', binding: 'drained_turn', current: () => true },
      toolCallId: `call-${randomUUID()}`,
      signal: new AbortController().signal
    }
    return services.orchestrator.mcpToolRegistry().call(name, args, request)
  }
  const relayRows = () => services.orchestrator.getMessagesForPersistence(job.id).filter((message) => message.ownerRelay)
  return { home, services, bots, store, job, ask, ownerWrites, show, end, call, relayRows }
}

describe('a relayed owner answer through the real profile', () => {
  it('shows the thread\'s question, binds the owner\'s reply, delivers it exactly, and Forget reaches the thread', async () => {
    const w = await world()
    const asked = w.ask()
    const turn = await w.ownerWrites('What does the login thread need?', 'c1')
    const { questionId, bubble } = await w.show(turn, asked.requestId)
    expect(w.store.question(questionId)!.spec).toMatchObject({ question: 'Which database?', relay: { threadId: w.job.id, requestId: asked.requestId, questionId: 'db' } })

    const answer = await w.ownerWrites(OWNER_TEXT, 'a1', bubble.id)
    const outcome = await w.call('request_answer', { requestId: asked.requestId, ownerReply: questionId, clientRequestId: 'k1' }, answer.threadId, answer.runId)
    expect(JSON.parse(outcome.text)).toMatchObject({ ok: true, threadId: w.job.id })
    const saved = answer.message.text
    expect(saved).toBe(OWNER_TEXT.trim())
    expect(await asked.answered).toEqual({ db: saved })
    expect(asked.source()).toEqual({ db: { kind: 'typed', botId: BOT, botName: 'Relay bot', messageId: answer.message.id } })
    expect(w.relayRows()).toMatchObject([{ role: 'system', ownerRelay: { text: saved, messageId: answer.message.id } }])

    // The owner forgets their answer in the bot's chat: the thread's row loses the words.
    const seq = w.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${answer.message.id}`)!.seq as number
    w.bots.service.memoryForget(BOT, `j${seq}`)
    expect(w.relayRows()[0]!.ownerRelay).toMatchObject({ forgotten: true })
    expect(JSON.stringify(w.services.orchestrator.getMessagesForPersistence(w.job.id))).not.toContain('staging')
    // Saved at once, before the binding is marked done: a crash now finds no words on disk.
    expect(JSON.stringify(w.services.threads.loadThreadData(w.job.id).messages)).not.toContain('staging')
  })

  it('refuses the relay while the secret store can\'t be read', async () => {
    const w = await world()
    const asked = w.ask()
    const turn = await w.ownerWrites('What does the login thread need?', 'c1')
    const { questionId, bubble } = await w.show(turn, asked.requestId)
    const answer = await w.ownerWrites('Postgres, plainly', 'a1', bubble.id)
    mkdirSync(join(w.home, 'secrets'), { recursive: true })
    writeFileSync(join(w.home, 'secrets', 'refs.json'), '{ not json')
    const outcome = JSON.parse((await w.call('request_answer', { requestId: asked.requestId, ownerReply: questionId, clientRequestId: 'k1' }, answer.threadId, answer.runId)).text)
    expect(outcome).toMatchObject({ ok: false, reason: 'protected_value' })
    expect(w.services.questions.listPendingForThread(w.job.id).map((entry) => entry.requestId)).toEqual([asked.requestId])
    expect(w.relayRows()).toEqual([])
    // Still waiting: the profile's shutdown ends it.
    asked.answered.catch(() => undefined)
  })

  it('refuses words holding a key saved in the profile\'s store, read through the real vault', async () => {
    const w = await world()
    mkdirSync(join(w.home, 'secrets'), { recursive: true })
    writeFileSync(join(w.home, 'secrets', 'refs.json'), JSON.stringify({ DEPLOY_TOKEN: 'zebra-crossing-42' }))
    const asked = w.ask()
    asked.answered.catch(() => undefined)
    const turn = await w.ownerWrites('What does the login thread need?', 'c1')
    const { questionId, bubble } = await w.show(turn, asked.requestId)
    const answer = await w.ownerWrites('use zebra-crossing-42 for it', 'a1', bubble.id)
    expect(JSON.parse((await w.call('request_answer', { requestId: asked.requestId, ownerReply: questionId, clientRequestId: 'k1' }, answer.threadId, answer.runId)).text)).toMatchObject({ ok: false, reason: 'protected_value' })
    expect(w.relayRows()).toEqual([])
  })

  it('a thread in the trash keeps a forgotten answer to remove until its restore; a reset takes delivered answers out', async () => {
    const w = await world()
    const delivered = async (key: string) => {
      const asked = w.ask()
      const turn = await w.ownerWrites('Anything waiting?', `c-${key}`)
      const { questionId, bubble } = await w.show(turn, asked.requestId)
      const answer = await w.ownerWrites(`the staging one ${key}`, `a-${key}`, bubble.id)
      expect(JSON.parse((await w.call('request_answer', { requestId: asked.requestId, ownerReply: questionId, clientRequestId: key }, answer.threadId, answer.runId)).text)).toMatchObject({ ok: true })
      await w.end(answer)
      return answer
    }
    const first = await delivered('k1')
    await w.services.trashThread(w.job.id)
    const seq = w.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${first.message.id}`)!.seq as number
    w.bots.service.memoryForget(BOT, `j${seq}`)
    // In the trash, its row can't be reached: it stays to do, so a restore can't bring the words back.
    expect(w.bots.ownerReplies.forgottenDeliveries().rows).toHaveLength(1)
    await w.services.restoreThread(w.job.id)
    expect(w.bots.ownerReplies.forgottenDeliveries().rows).toEqual([])
    expect(JSON.stringify(w.services.threads.loadThreadData(w.job.id).messages)).not.toContain('staging')

    await delivered('k2')
    expect(JSON.stringify(w.services.orchestrator.getMessagesForPersistence(w.job.id))).toContain('staging one k2')
    await w.bots.resetBot(BOT)
    expect(w.relayRows().map((row) => row.ownerRelay!.forgotten)).toEqual([true, true])
    expect(JSON.stringify(w.services.threads.loadThreadData(w.job.id).messages)).not.toContain('staging')
  })

  it('closes the bubble once the thread no longer waits, and a history wipe takes delivered words out of the thread', async () => {
    const w = await world()
    const first = w.ask()
    const turn = await w.ownerWrites('Anything waiting?', 'c1')
    const shown = await w.show(turn, first.requestId)
    // The owner answers in the thread itself: the copy in the chat says it is no longer needed.
    expect(w.services.questions.settle(first.requestId, { db: 'sqlite' }, { kind: 'user', via: 'gui' })).toEqual({ ok: true })
    expect(w.store.question(shown.questionId)!.status).toBe('withdrawn')

    const second = w.ask()
    const again = await w.ownerWrites('And now?', 'c2')
    const next = await w.show(again, second.requestId)
    const answer = await w.ownerWrites('Postgres, the staging one', 'a2', next.bubble.id)
    expect(JSON.parse((await w.call('request_answer', { requestId: second.requestId, ownerReply: next.questionId, clientRequestId: 'k2' }, answer.threadId, answer.runId)).text)).toMatchObject({ ok: true })
    expect(w.relayRows().at(-1)!.ownerRelay).toMatchObject({ text: 'Postgres, the staging one' })
    // Delivered and answered: its bubble stays answered, not withdrawn.
    expect(w.store.question(next.questionId)!.status).toBe('answered')

    await w.bots.wipeMemory(BOT, 'saved')
    expect(w.relayRows().at(-1)!.ownerRelay).toMatchObject({ forgotten: true })
    expect(JSON.stringify(w.services.orchestrator.getMessagesForPersistence(w.job.id))).not.toContain('staging')
    // The binding is still known as used: a retry under a new key sends nothing.
    expect(w.bots.ownerReplies.stateOf(BOT, next.questionId)).toMatchObject({ state: 'delivered' })
  })
})
