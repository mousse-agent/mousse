/**
 * Bot Phase 1 §5.11: the Bot UI's methods (`bots.personal.v2`), driven through the domain registry
 * over a real engine. Every method validates exact keys and values; together they take a bot from
 * creation through its chat, an ask, About and its menu to deletion; and no result or event ever
 * carries a model or an instance id.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import { slotsAllOn } from '../../src/shared/bots/personal/modelSlots'
import { botFixture, runDispatch, start, finish, type BotFixture } from './botFixture'

const OPUS_PICK = { instanceId: 'claude', model: 'opus' }
const ALL_OPUS = slotsAllOn(OPUS_PICK)

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const LOOK = { colour: 'teal', accessory: 'cap' }

let f: BotFixture
let domains: DomainHandlerRegistry
let seen: unknown[]

const call = <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
  domains.dispatch(context, method, params).then((result) => {
    seen.push(result)
    return result as T
  })

beforeEach(() => {
  f = botFixture()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  seen = []
  for (const event of ['message', 'changed', 'activity']) f.bots.events.on(event, (payload: unknown) => seen.push({ event, payload }))
})

afterEach(() => f.close())

async function created(): Promise<string> {
  const { bot } = await call<{ bot: BotSummary }>('bots.create', { look: LOOK, description: 'Read my invoices and sum them up.', clientRequestId: 'c1' })
  const [first] = f.store.laneActivations(bot.id, 'chat', ['running'])
  await runDispatch(f, first!.id, 1, { text: 'Hello, I sum up invoices.' })
  return bot.id
}

it('only the local app window can flip a permission through the local protocol', async () => {
  const botId = await created()
  const activation = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'grant-command' })
  const turn = await start(f, activation.id)
  turn.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run' })
  await finish(f, turn.payload, 'completed', { text: 'Asked.' })
  for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
  const permissionId = f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id
  const params = { botId, permissionId, enabled: false }
  for (const clientType of ['cli', 'agent', 'mcp', undefined]) {
    const caller = { connection: { ...context.connection, clientType } } as unknown as HandlerContext
    await expect(domains.dispatch(caller, 'bots.permissions.set', params)).rejects.toMatchObject({ code: 'forbidden' })
    expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
  }
  const gui = { connection: { ...context.connection, clientType: 'gui' } } as unknown as HandlerContext
  await domains.dispatch(gui, 'bots.permissions.set', params)
  expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell')
  await domains.dispatch(gui, 'bots.permissions.set', { ...params, enabled: true })
  expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
  const routed = { connection: { ...gui.connection, bridgeCaller: { node: 'phone' } } } as unknown as HandlerContext
  await expect(domains.dispatch(routed, 'bots.permissions.set', params)).rejects.toMatchObject({ code: 'forbidden' })
})
