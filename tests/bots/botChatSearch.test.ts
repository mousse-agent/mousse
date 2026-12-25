/**
 * Personal bot chats (like @Loki) are searchable through BotChatService, `threads.search` RPC
 * (with remote `botReach` filtering), and the `thread_search` / `thread_read` MCP tools.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { Thread, ThreadSearchResult } from '../../src/shared/types'
import { botFixture, createBot, flush, runDispatch, type BotFixture } from './botFixture'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'

let f: BotFixture
let fx: DelegationFixture | undefined
let lokiId: string
let atlasId: string

beforeEach(async () => {
  f = botFixture()
  ;({ botId: lokiId } = await createBot(f, { name: 'Loki', reply: 'Hey, I am Loki.' }))
  ;({ botId: atlasId } = await createBot(f, { name: 'Atlas', reply: 'Atlas ready.' }))

  // Send real chat turns to Loki so `bot_messages` contains owner and bot messages.
  await f.bots.service.chatSend({ botId: lokiId, text: 'Can we plan a skydiving trip in Dubai?', clientRequestId: 'loki-m1' })
  await flush()
  const act1 = f.store.laneActivations(lokiId, 'chat', ['running'])[0]!
  await runDispatch(f, act1.id, 1, { text: 'Sure! Skydive Dubai over the Palm is famous.' })

  await f.bots.service.chatSend({ botId: lokiId, text: 'Also check weather for November.', clientRequestId: 'loki-m2' })
  await flush()
  const act2 = f.store.laneActivations(lokiId, 'chat', ['running'])[0]!
  await runDispatch(f, act2.id, 1, { text: 'November mornings have clear skies.' })

  // A hidden wake notice must never surface in search or thread_read.
  f.store.insertMessage({
    id: 'bm_wake_secret_skydiving',
    botId: lokiId,
    at: '2026-06-01T00:00:00.000Z',
    author: 'owner',
    kind: 'notice',
    text: 'Internal wake notice about skydivingsecret',
    chips: [],
    askId: null,
    error: null,
    activationId: null,
    attachments: null,
    clientRequestId: null
  })
})

afterEach(() => {
  fx?.dispose()
  fx = undefined
  f.close()
})

describe('bot chat search', () => {
  it('finds single-word, multi-word, bot-name + message, and cross-message hits while hiding wake notices and deleted bots', async () => {
    const single = f.bots.service.searchChats('skydiving')
    expect(single.some((h) => h.botId === lokiId && h.matchType === 'message' && h.snippet?.includes('skydiving'))).toBe(true)

    const multi = f.bots.service.searchChats('skydiving dubai')
    expect(multi.some((h) => h.botId === lokiId && h.matchType === 'message')).toBe(true)

    const namePlusMsg = f.bots.service.searchChats('loki november')
    expect(namePlusMsg.some((h) => h.botId === lokiId && h.matchType === 'message' && h.snippet?.toLowerCase().includes('november'))).toBe(true)

    // Cross-message match works both in perBot (sidebar) and normal (palette / thread_search) mode.
    const cross = f.bots.service.searchChats('skydiving november', { perBot: true })
    expect(cross.map((h) => h.botId)).toEqual([lokiId])
    const crossNormal = f.bots.service.searchChats('skydiving november')
    expect(crossNormal.some((h) => h.botId === lokiId && h.matchType === 'message')).toBe(true)

    // Hidden wake notice is excluded.
    expect(f.bots.service.searchChats('skydivingsecret')).toEqual([])

    // Deleted bot is excluded.
    await f.bots.service.delete(atlasId, 'local')
    expect(f.bots.service.searchChats('Atlas')).toEqual([])
  })

  it('shows a chat-only block as its text in the hit, the bots list and a reply quote', async () => {
    await f.bots.service.chatSend({ botId: lokiId, text: 'Draft the email', clientRequestId: 'loki-m3' })
    await flush()
    const act = f.store.laneActivations(lokiId, 'chat', ['running'])[0]!
    await runDispatch(f, act.id, 1, { text: '```chat-only\nDear Sam, the parachute is packed.\n```\n\nIt is in chat.' })
    const hit = f.bots.service.searchChats('parachute').find((one) => one.matchType === 'message')!
    expect(hit.snippet).toContain('Dear Sam, the parachute')
    expect(hit.snippet).not.toContain('chat-only')
    const listed = f.bots.service.list().bots.find((bot) => bot.id === lokiId)!
    expect(listed.last?.text).toBe('Dear Sam, the parachute is packed.')
    await f.bots.service.chatSend({ botId: lokiId, text: 'Shorter please', clientRequestId: 'loki-m4', replyTo: hit.messageId! })
    expect(f.bots.service.chatList(lokiId).messages.find((row) => row.text === 'Shorter please')?.replyTo?.text).toBe('Dear Sam, the parachute is packed.')
  })

  it('includes bot chats in threads.search for local GUI, omits them for titlesOnly and routedAgent, respects combined perThread limits, and gates remote callers with botReach', async () => {
    const fakeThreads = {
      searchThreadsAsync: async () => [{ threadId: 't-1', threadName: 'Skydiving thread', matchType: 'message' as const, messageId: 'tm1', snippet: 'skydiving thread hit' }] as ThreadSearchResult[],
      listAllThreads: () => [] as Thread[]
    }
    const call = (connection: Record<string, unknown>, params: Record<string, unknown>, opts: { canReach?: (botId: string, node: string) => boolean; routedAgent?: true } = {}) =>
      dispatchMethod(
        {
          mms: {
            threads: fakeThreads,
            personalBots: f.bots,
            ...(opts.canReach ? { botReach: { canReach: opts.canReach } } : {})
          },
          globalSequence: () => 0,
          connection,
          ...(opts.routedAgent ? { routedAgent: true as const } : {})
        } as unknown as HandlerContext,
        'threads.search',
        params
      ) as Promise<{ results: ThreadSearchResult[] }>

    const local = await call({ id: 'gui-1', clientType: 'gui' }, { query: 'skydiving' })
    expect(local.results.some((r) => r.botId === lokiId && r.matchType === 'message' && r.messageId)).toBe(true)

    const perThread = await call({ id: 'gui-1', clientType: 'gui' }, { query: 'skydiving november', perThread: true })
    expect(perThread.results.some((r) => r.botId === lokiId)).toBe(true)

    // Combined perThread limit is respected across threads + bots.
    const perThreadCapped = await call({ id: 'gui-1', clientType: 'gui' }, { query: 'skydiving', perThread: true, limit: 1 })
    expect(perThreadCapped.results).toHaveLength(1)

    // Composer `#` tag picker asks for `titlesOnly`: bot chats stay out.
    const titlesOnly = await call({ id: 'gui-1', clientType: 'gui' }, { query: 'Loki', titlesOnly: true })
    expect(titlesOnly.results.some((r) => Boolean(r.botId))).toBe(false)

    // Remote caller only sees bots allowed by `botReach.canReach`.
    const deniedRemote = await call(
      { id: 'bridge-1', clientType: 'bridge', bridgeCaller: { node: 'node-b' } },
      { query: 'skydiving' },
      { canReach: () => false }
    )
    expect(deniedRemote.results.some((r) => Boolean(r.botId))).toBe(false)

    const allowedRemote = await call(
      { id: 'bridge-1', clientType: 'bridge', bridgeCaller: { node: 'node-b' } },
      { query: 'skydiving' },
      { canReach: (id, node) => id === lokiId && node === 'node-b' }
    )
    expect(allowedRemote.results.some((r) => r.botId === lokiId)).toBe(true)

    // Remote MCP agent search (`routedAgent: true`) excludes bot chats even when device reach allows the bot.
    const routedAgent = await call(
      { id: 'bridge-1', clientType: 'bridge', bridgeCaller: { node: 'node-b' } },
      { query: 'skydiving' },
      { canReach: () => true, routedAgent: true }
    )
    expect(routedAgent.results.some((r) => Boolean(r.botId))).toBe(false)
  })

  it('exposes bot chats in thread_search and reads them via thread_read for regular agents without exposing internal homeThreadId', async () => {
    fx = delegationFixture()
    const callerThreadId = 'thread-caller'
    const homeThreadId = `thread:bot:${lokiId}`
    const run = await fx.runningRun(callerThreadId)
    const remoteNode = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa'
    const fake = fakeAppToolHost({
      threadMeta: (id) => (id === callerThreadId
        ? ({ id: callerThreadId, name: 'Caller', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', order: 0 } as Thread)
        : id === homeThreadId
          ? ({ id: homeThreadId, name: 'Loki', botOwned: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', order: 0 } as Thread)
          : undefined),
      listThreads: () => [],
      searchThreads: () => [],
      searchBotChats: (query, limit, options) => f.bots.searchBotChats(query, limit, options),
      readBotChat: (ref) => f.bots.readBotChat(ref),
      botRole: (id) => (id === homeThreadId ? 'activation' : undefined),
      remoteThreads: {
        computerFor: () => ({ ok: true, computer: 'Studio', node: remoteNode }),
        search: async () => ({
          searched: true,
          results: [{
            threadId: `${remoteNode}:internal-home-thread`,
            threadName: 'Loki',
            botId: 'bot-remote',
            matchType: 'message',
            messageId: 'bm_r1',
            snippet: 'Remote skydiving chat'
          }]
        })
      } as never
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host, {
      bots: () => ({
        host: {
          bots: { list: () => [{ botId: lokiId, name: 'Loki' }] }
        }
      }) as never
    })
    turns.register(appTurn({ threadId: callerThreadId, runId: run.runId }))
    const req = () => request({ threadId: callerThreadId, runId: run.runId })

    const searchOutcome = await registry.call('thread_search', { query: 'skydiving' }, req())
    expect(searchOutcome.isError).not.toBe(true)
    const searchData = JSON.parse(searchOutcome.text) as { results: Array<Record<string, unknown>> }
    const lokiHit = searchData.results.find((r) => r.kind === 'bot_chat' && r.botId === lokiId)
    expect(lokiHit).toBeDefined()
    expect(lokiHit?.threadId).toBe(`bot:${lokiId}`)
    expect(String(lokiHit?.link)).toMatch(new RegExp(`^mousse://bot/${lokiId}/message/`))
    expect(String(lokiHit?.snippet ?? '').toLowerCase()).toContain('skydiving')

    // Remote thread_search replaces the remote internal homeThreadId with `bot:<node>:<botId>`.
    const remoteSearch = await registry.call('thread_search', { query: 'skydiving', computer: 'Studio' }, req())
    expect(remoteSearch.isError).not.toBe(true)
    const remoteHit = (JSON.parse(remoteSearch.text) as { results: Array<Record<string, unknown>> }).results[0]!
    expect(remoteHit.kind).toBe('bot_chat')
    expect(remoteHit.threadId).toBe(`bot:${remoteNode}:bot-remote`)
    expect(remoteHit.link).toBe(`mousse://bot/${remoteNode}:bot-remote/message/bm_r1`)

    // Reading by `bot:<name>`, `bot:<id>`, and addressed `thread: "bot:<name>"` all return owner-visible chat messages.
    const readByName = await registry.call('thread_read', { threadId: 'bot:Loki', view: 'messages' }, req())
    expect(readByName.isError).not.toBe(true)
    const messages = (JSON.parse(readByName.text) as { messages: Array<{ text: string }> }).messages
    expect(messages.some((m) => m.text.includes('skydiving trip in Dubai'))).toBe(true)
    expect(messages.some((m) => m.text.includes('skydivingsecret'))).toBe(false)

    const readAddressed = await registry.call('thread_read', { thread: 'bot:Loki', view: 'summary' }, req())
    expect(readAddressed.isError).not.toBe(true)
    expect((JSON.parse(readAddressed.text) as { botName: string }).botName).toBe('Loki')

    const summary = await registry.call('thread_read', { threadId: `bot:${lokiId}`, view: 'summary' }, req())
    expect(summary.isError).not.toBe(true)
    const summaryData = JSON.parse(summary.text) as { botName: string; messages: number }
    expect(summaryData.botName).toBe('Loki')
    expect(summaryData.messages).toBeGreaterThanOrEqual(4)

    // Remote bot chat refs refuse clearly instead of reporting local bot_not_found.
    const remoteRead = await registry.call('thread_read', { threadId: `bot:${remoteNode}:bot-remote`, view: 'messages' }, req())
    expect(remoteRead.isError).toBe(true)
    expect(remoteRead.text).toContain('another computer')

    // Other tools (`thread_wait`) do not bypass scope checks via `bot:` refs.
    const waitOnBot = await registry.call('thread_wait', { threadId: 'bot:Loki' }, req())
    expect(waitOnBot.isError).toBe(true)

    // Raw internal bot execution thread remains refused.
    const rawRead = await registry.call('thread_read', { threadId: homeThreadId, view: 'messages' }, req())
    expect(rawRead.isError).toBe(true)
    expect(rawRead.text).toContain('scope_denied')
  })
})
