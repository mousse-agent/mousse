import { afterEach, describe, expect, it } from 'vitest'
import { botItems, saveBotItem } from '../../src/mms/bots/memory/items'
import { botItemTools } from '../../src/mms/run/mcp/appTools/botItems'
import type { BotMemoryToolHost } from '../../src/mms/run/mcp/appTools/botMemory'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { disposeFixtures, memoryFixture, type MemoryFixture } from '../bots/memory/memoryFixture'
import { appTurn, refusalOf } from './appToolsFixture'

/**
 * The open items' tools as a bot calls them: the bot and the kind of turn come from the host, never from arguments;
 * an ask is listed against the owner's message that started the turn; what the owner did not start is marked so.
 */

afterEach(disposeFixtures)

const activations: Record<string, { botId: string; activationId: string; lane: 'chat' | 'run'; memoryLane?: 'chat' | 'run'; role?: 'home' | 'activation' | 'context' }> = {
  'ada-home': { botId: 'ada', activationId: 'act-chat', lane: 'chat', memoryLane: 'chat' },
  'ada-run': { botId: 'ada', activationId: 'act-run', lane: 'run' },
  'bob-home': { botId: 'bob', activationId: 'act-bob', lane: 'chat', memoryLane: 'chat' }
}

const turn = (threadId: string, activationId?: string): AppToolTurn => ({
  turnToken: 't',
  ...appTurn({ threadId, runId: 'r', ...(activationId ? { bot: { activationId } as BotAuthority } : {}) })
})

function context(threadId: string, activationId?: string): ToolCallContext {
  return {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: turn(threadId, activationId),
    toolCallId: 'call-1',
    signal: new AbortController().signal,
    transport: 'mcp'
  }
}

function setup(fx: MemoryFixture) {
  const host: BotMemoryToolHost = { activationOf: (threadId) => activations[threadId], memory: fx.store }
  const tools = new Map(botItemTools(host).map((tool) => [tool.name, tool]))
  const call = async (name: string, threadId: string, args: Record<string, unknown>) => {
    const outcome = await tools.get(name)!.handler(args, context(threadId, activations[threadId]?.activationId ?? 'none'))
    return { ...outcome, value: JSON.parse(outcome.text.startsWith('{') ? outcome.text : '{}') as { id?: string; item?: string; items?: string[]; open?: number; closed?: number; note?: string }, refusal: refusalOf(outcome) }
  }
  return { call, tools }
}

describe('the open items tools', () => {
  it('marks what unattended work adds, and never shows one bot another bot\'s items', async () => {
    const fx = memoryFixture()
    const { call } = setup(fx)
    const added = await call('item_save', 'ada-run', { text: 'Tell the owner when the nightly is out' })
    expect(added.value.item).toContain('added in your unattended work')
    expect((await call('item_list', 'bob-home', { state: 'all' })).value).toMatchObject({ items: [], open: 0, closed: 0 })
    // And another bot's id names nothing of its own.
    expect((await call('item_save', 'bob-home', { id: 'i1', state: 'done' })).isError).toBe(true)
    expect((await call('item_list', 'ada-run', {})).value.items).toHaveLength(1)
  })

  it('requires the current main run even if a caller knows the exact item, source and ask', async () => {
    const fx = memoryFixture()
    const seq = fx.message({ botId: 'ada', id: 'message', author: 'owner', text: 'Check the total.' })
    saveBotItem(fx.store, 'ada', { lane: 'chat', text: 'Check total', ownerAsk: 'ask1', source: seq })
    const [item] = botItems(fx.store, 'ada')
    let current = false
    let scoped = false
    let role: 'activation' | 'context' | 'subagent' = 'activation'
    const host: BotMemoryToolHost = {
      activationOf: () => ({ ...activations['ada-run']!, role, starter: 'local' }),
      memory: fx.store,
      scopedTurn: () => scoped,
      ownerAsks: {
        item: () => item!.id, attempt: () => 'a1',
        evidence: (_bot, _from, runId) => current && runId === 'r' ? { ask: 'ask1', attempt: 'a1', outside: true } : undefined
      } as BotMemoryToolHost['ownerAsks']
    }
    const tools = new Map(botItemTools(host).map((tool) => [tool.name, tool]))
    const ctx = context('ada-run', 'act-run')
    const save = () => tools.get('item_save')!.handler({ id: item!.id, note: 'Checking', found: { claim: 'Two tickets', source: `j${seq}` } }, ctx)
    const list = () => tools.get('item_list')!.handler({ query: item!.id }, ctx)
    expect((await save()).isError).toBe(true)
    current = true
    scoped = true
    expect((await save()).isError).toBe(true)
    expect((await list()).isError).toBe(true)
    scoped = false
    for (role of ['context', 'subagent'] as const) expect((await save()).isError).toBe(true)
    expect(botItems(fx.store, 'ada')).toEqual([item])
    role = 'activation'
    expect((await save()).text).toContain('evidence')
    expect(fx.store.journal('ada').at(-1)).toMatchObject({ external: true, who: 'bot' })
    expect((await list()).text).toContain('evidence')
    current = false
    expect((await list()).text).not.toContain('evidence')
  })

  it('refuses invalid argument types, empty update text, and oversize link lists with invalid_arguments before writing', async () => {
    const fx = memoryFixture()
    const { call } = setup(fx)
    const created = await call('item_save', 'ada-home', { text: 'Ship the item fix' })
    expect(created.isError).toBeUndefined()
    for (const args of [
      { id: 12 },
      { text: 123 },
      { id: created.value.id, text: '   ' },
      { id: created.value.id, note: 42 },
      { text: 'Too many links', links: Array.from({ length: 13 }, (_, n) => `https://example.com/${n}`) },
      { text: 'Bad state', state: 'shipped' },
      { text: 'Bad source', source: 7 }
    ]) {
      expect((await call('item_save', 'ada-home', args)).refusal?.code).toBe('invalid_arguments')
    }
    expect((await call('item_list', 'ada-home', { state: 'unknown' })).refusal?.code).toBe('invalid_arguments')
    expect((await call('item_list', 'ada-home', { state: 'all' })).value.items).toHaveLength(1)
  })
})
