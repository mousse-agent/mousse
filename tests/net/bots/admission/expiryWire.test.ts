import { afterEach, expect, it } from 'vitest'
import { BotRecordAuthorization } from '../../../../src/mms/bots/space/admission'
import { SpaceHostService } from '../../../../src/mms/spaces/host'
import { SpaceClientService } from '../../../../src/mms/spaces/client'
import { NetSyncSession } from '../../../../src/mms/net/sync/session'
import { canonicalJson, decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import { NetError, newId, spaceMetaStream } from '../../../../src/shared/net'
import { channels, cleanup, disposers, peer } from '../../spaces/host/helpers'
import { setup } from './helpers'
afterEach(cleanup)
it('delivers the signed expired marker on its indexed human trigger stream over real TLS without an accepted binding', async () => {
  const f = await setup()
  f.p.clock.advance(150000)
  const input = f.message(30001),
    result = f.service.admit(input),
    marker = f.outbox.list(input.stream)[0],
    env = decodeEnvelope(marker.envelope).envelope,
    descriptor = f.p.store.getStream(input.stream)!,
    evidence = f.p.projection.state(f.space.space)!
  expect(result.kind).toBe('expired')
  const gate = new BotRecordAuthorization({
      identity: f.p.identity,
      meta: f.p.projection,
      store: f.p.store,
      binding: () => undefined,
      historicalBot: (space, bot, auth) =>
        space === f.space.space &&
        auth.metaEpoch === evidence.applied.epoch &&
        auth.metaSeq === evidence.applied.seq
          ? (() => {
              const value = evidence.bots.get(bot)
              return (
                value && {
                  owner: value.owner,
                  hostNode: value.delegation.hostNode,
                  keyEpoch: value.delegation.keyEpoch
                }
              )
            })()
          : undefined,
      historicalMember: (space, user, auth) => !!f.p.projection.memberAt(space, user, auth),
      historicalCanSteer: (space, bot, user, auth) =>
        space === f.space.space &&
        auth.metaEpoch === evidence.applied.epoch &&
        auth.metaSeq === evidence.applied.seq &&
        evidence.members.has(user) &&
        evidence.bots.get(bot)?.policy.steer.kind === 'everyone'
    }),
    authority = new SpaceHostService({ ...f.p.host.options, botAuthorization: gate }),
    tls = await channels(f.p, f.p),
    server = new NetSyncSession({
      channel: tls.server,
      identity: f.p.identity,
      store: f.p.store,
      authority,
      clock: f.p.clock
    }),
    client = new NetSyncSession({
      channel: tls.client,
      identity: f.p.identity,
      store: f.p.store,
      clock: f.p.clock
    })
  disposers.push(
    () => server.close(),
    () => client.close()
  )
  await Promise.all([server.opened, client.opened])
  const position = await client.append(input.stream, marker.id, marker.envelope, marker.sig)
  expect(position).toMatchObject({ epoch: 1, seq: 2 })
  expect(authority.threadBinding(input.stream)).toBeUndefined()
  expect(f.p.store.listStreams({ space: f.space.space })).toHaveLength(2)
  expect(await client.append(input.stream, marker.id, marker.envelope, marker.sig)).toEqual(
    position
  )
  const consumer = new SpaceClientService({
    db: f.p.db,
    identity: f.p.identity,
    keys: f.p.keys,
    store: f.p.store,
    outbox: f.outbox,
    meta: f.p.projection,
    clock: f.p.clock,
    localRoutes: f.p.routes,
    metaStream: (d) => spaceMetaStream(d.space),
    connectJoin: async () => {
      throw new NetError('forbidden')
    },
    connectSpace: async () => {
      throw new NetError('forbidden')
    },
    atomicStoreHooks: true,
    verifyBotRecord: (record, stream) => gate.verifyHistory(record, stream)
  })
  disposers.push(() => consumer.close())
  const stored = f.p.store.getById(input.stream, marker.id)!
  expect(() => consumer.verifyRecord(stored, descriptor, false)).not.toThrow()
  const bad = { ...env, id: newId('event'), refs: { ...env.refs, subject: newId('event') } }
  let bytes = canonicalJson(bad)
  await expect(
    client.append(input.stream, bad.id, bytes, f.p.keys.signAsBot(f.bot, bytes))
  ).rejects.toMatchObject({ code: 'forbidden' })
  const progress = {
    ...env,
    id: newId('event'),
    type: 'bot.run.progress',
    body: { text: 'No admitted execution' }
  }
  bytes = canonicalJson(progress)
  await expect(
    client.append(input.stream, progress.id, bytes, f.p.keys.signAsBot(f.bot, bytes))
  ).rejects.toMatchObject({ code: 'forbidden' })
  f.p.identity.revoke(f.bot)
  expect(gate.canWrite(descriptor, env, peer(f.p))).toBe(false)
  expect(() => consumer.verifyRecord(stored, descriptor, false)).not.toThrow()
})
