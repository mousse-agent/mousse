import { afterEach, describe, expect, it } from 'vitest'
import { BotPresenceService, BotPresenceReceiver } from '../../../../src/mms/bots/space/presence'
import { canonicalJson } from '../../../../src/mms/net/sync/codec'
import { cleanup, peer } from '../../spaces/host/helpers'
import { setup } from '../admission/helpers'
import type { PresenceMessage } from '../../../../src/shared/net'
afterEach(cleanup)
describe('durable signed bot presence with private content suppression', () => {
  it('rejects signed replay/forgery and becomes reconnecting at45s/offline at90s with durable replay fences after receiver restart', async () => {
    const f = await setup(),
      sent: PresenceMessage[] = [],
      producer = new BotPresenceService({
        db: f.p.db,
        store: f.p.store,
        identity: f.p.identity,
        keys: f.p.keys,
        registry: f.registry,
        executions: f.executions,
        send: async (message) => {
          sent.push(message)
        }
      }),
      options = { db: f.p.db, identity: f.p.identity, meta: f.p.projection, store: f.p.store },
      receiver = new BotPresenceReceiver(options)
    await producer.publish(f.bot, f.parent)
    const message = sent[0],
      caller = peer(f.p)
    expect(receiver.receive(message, caller)).toBe(true)
    expect(receiver.receive(message, caller)).toBe(false)
    expect(receiver.view(f.parent, f.bot).state).toBe('idle')
    const changed = { ...message, counter: message.counter + 1 }
    expect(receiver.receive(changed, caller)).toBe(false)
    expect(new BotPresenceReceiver(options).receive(message, caller)).toBe(false)
    expect(new BotPresenceReceiver(options).view(f.parent, f.bot).state).toBe('offline')
    f.p.clock.advance(45000)
    expect(receiver.view(f.parent, f.bot).state).toBe('reconnecting')
    f.p.clock.advance(45000)
    expect(receiver.view(f.parent, f.bot).state).toBe('offline')
    await producer.publish(f.bot, f.parent)
    expect(receiver.receive(sent[1], caller)).toBe(true)
    f.p.identity.revoke(f.bot)
    expect(receiver.view(f.parent, f.bot).state).toBe('offline')
    expect(receiver.receive(sent[1], caller)).toBe(false)
  })
})

it('rejects a withheld previously unseen higher counter without refreshing liveness or burning the counter', async () => {
  const f = await setup(),
    receiver = new BotPresenceReceiver({
      db: f.p.db,
      identity: f.p.identity,
      meta: f.p.projection,
      store: f.p.store
    })
  const sign = (counter: number) => {
    const unsigned = {
      t: 'presence' as const,
      stream: f.parent,
      subject: f.bot,
      counter,
      ts: f.p.clock.now(),
      state: 'idle' as const
    }
    return {
      ...unsigned,
      sig: Buffer.from(f.p.keys.signAsBot(f.bot, canonicalJson(unsigned))).toString('base64url')
    }
  }
  expect(receiver.receive(sign(1), peer(f.p))).toBe(true)
  const withheld = sign(2)
  f.p.clock.advance(75000)
  expect(receiver.receive(withheld, peer(f.p))).toBe(false)
  expect(receiver.view(f.parent, f.bot).state).toBe('reconnecting')
  expect(receiver.receive(sign(2), peer(f.p))).toBe(true)
})
