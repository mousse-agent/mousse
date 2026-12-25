/** Creation boundaries: before the bot, before its turn, after its turn; retry or startup, racing and refused requests. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { BotDefinitionStore } from '../../src/mms/bots/definitions/BotDefinitionStore'
import { BotStore } from '../../src/mms/bots/store/BotStore'
import { botFixture, type BotFixture } from './botFixture'

/** The device the bot is made from. */
const PHONE = `nod_${'7'.repeat(26)}`
let f: BotFixture
let reopened: BotStore | undefined
const input = { look: { colour: 'blue', accessory: 'crown' }, description: 'Track my spending.', clientRequestId: 'create-once', starter: PHONE }
beforeEach(() => { f = botFixture() })
afterEach(() => {
  vi.restoreAllMocks()
  f.bots.close()
  reopened?.close()
  reopened = undefined
  f.close()
})

function restart(): void {
  f.bots.close()
  reopened = new BotStore({ profileHome: f.profile, clock: () => f.clock.now })
  f.bots = new BotEngine({ ...f.host, store: reopened, definitions: new BotDefinitionStore(reopened.directory, (id) => reopened!.registry(id)?.revision ?? null) })
}

for (const boundary of ['before bot', 'before home', 'before turn', 'after turn'] as const) {
  for (const recovery of ['retry', 'startup'] as const) {
    if (boundary === 'before bot' && recovery === 'startup') continue // No accepted bot exists to repair.
    it(`${recovery} keeps one bot and first turn after stopping ${boundary}`, async () => {
      f.oneShot.fail = true
      const engine = f.bots
      if (boundary === 'before bot') vi.spyOn(f.store, 'approve').mockImplementationOnce(() => { throw new Error('stopped') })
      else if (boundary === 'before home') vi.spyOn(engine, 'ensureHome').mockImplementationOnce(() => { throw new Error('stopped') })
      else {
        const inner = engine as unknown as { enqueue(...args: unknown[]): Promise<unknown> }
        const enqueue = inner.enqueue.bind(engine)
        vi.spyOn(inner, 'enqueue').mockImplementationOnce(async (...args) => {
          if (boundary === 'after turn') await enqueue(...args)
          throw new Error('stopped')
        })
      }
      await expect(engine.service.create(input)).rejects.toThrow('stopped')
      const accepted = engine.service.list().bots[0]?.id
      if (boundary === 'before bot') expect(accepted).toBeUndefined()
      restart()
      if (recovery === 'startup') {
        await f.bots.reconcileOnStartup()
        await f.bots.reconcileOnStartup()
        expect(reopened!.activationByKey('create:create-once')?.botId).toBe(accepted)
      }
      const again = await f.bots.service.create(input)
      if (accepted) expect(again.bot.id).toBe(accepted)
      expect(f.bots.service.list().bots).toHaveLength(1)
      const turns = reopened!.listActivations().filter((row) => row.idempotencyKey === 'create:create-once')
      expect(turns).toHaveLength(1)
      expect(turns[0]).toMatchObject({ botId: again.bot.id, lane: 'chat' })
      expect(turns[0]!.trigger.starter, 'whoever made it started its first turn').toBe(PHONE)
      expect(turns[0]!.trigger.input).toContain('set it with set_profile')
      // A different key is a separate create, even with the same description.
      await f.bots.service.create({ ...input, clientRequestId: 'another' })
      expect(f.bots.service.list().bots).toHaveLength(2)
    })
  }
}
