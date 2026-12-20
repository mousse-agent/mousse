import { afterEach, expect, it, vi } from 'vitest'
import { newId } from '../../../../src/shared/net'
import { profile, cleanup } from './profile'
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

it.each(['live', 'replay', 'snapshot'] as const)(
  'discovers signed foreign bot controls and new-node evidence through %s without globally pinning that owner',
  async (mode) => {
    const host = profile(),
      executor = profile(),
      fresh = profile()
    for (const p of [host, executor, fresh]) {
      await p.net.request('net.init', { listen: true })
      await p.net.request('net.protect', { passphrase: 'discovery-fixture' })
    }
    const space = host.spaces.host.create({ name: 'Foreign bot controls' }),
      channel = host.spaces.host.createChannel(space.space, 'general')
    await executor.spaces.client.join(
      executor.spaces.client.prepareJoin(host.spaces.host.invite(space.space).text)
    )
    await executor.spaces.client.connect(space.space)
    const rt = executor.net.runtime(),
      self = rt.identity.self()!,
      bot = newId('bot'),
      key = rt.keys.createBotKey(bot),
      delegation = rt.identity.issueBotDelegation({
        bot,
        key,
        name: 'Foreign participant',
        hostNode: self.node
      })
    await vi.waitFor(() =>
      expect(
        JSON.parse(
          Buffer.from(
            host.net.runtime().identity.roster(self.user)!.payload,
            'base64url'
          ).toString()
        ).bots
      ).toHaveLength(1)
    )
    executor.spaces.client.queue(space.meta, 'bot.added', {
      record: {
        bot,
        owner: self.user,
        delegation,
        displayName: 'Foreign',
        profile: 'chat',
        policy: { steer: { kind: 'everyone' }, visibility: 'private' }
      }
    })
    await executor.spaces.client.flush(space.space)
    await fresh.spaces.client.join(
      fresh.spaces.client.prepareJoin(host.spaces.host.invite(space.space).text)
    )
    await fresh.spaces.client.connect(space.space)
    const owner = host.net.runtime().identity.self()!,
      recipient = fresh.net.runtime().identity.self()!,
      created = host.spaces.private.prepareCreation(space.space, channel, [
        owner.user,
        recipient.user,
        self.user,
        bot
      ])
    await host.spaces.private.publishCreation(created.descriptor.id)
    await fresh.spaces.client.subscribe(channel)
    expect(fresh.net.runtime().identity.pinnedRootKey(self.user)).toBeUndefined()
    const proof = await fresh.spaces.session(space.space)!.discoverSpaceStream!(
        space.space,
        created.descriptor.id,
        fresh.spaces.meta.state(space.space)!.applied
      ),
      input = {
        descriptor: proof.descriptor,
        controllerEvent: proof.controllerEvents[0],
        parentOpenEvent: proof.parentOpenEvent
      },
      historical = fresh.spaces.private.options.rosterAt!
    fresh.spaces.private.options.rosterAt = (space, user, at, root) =>
      user === self.user ? undefined : historical(space, user, at, root)
    expect(() => fresh.spaces.private.validateCreation(input, 'history')).toThrow(
      expect.objectContaining({ code: 'meta_stale' })
    )
    fresh.spaces.private.options.rosterAt = historical
    expect(() =>
      fresh.net.runtime().db.transaction(() => {
        fresh.net.runtime().identity.pinUser(self.user, host.net.runtime().keys.rootKey()!)
        fresh.spaces.private.validateCreation(input, 'history')
      })
    ).toThrow(expect.objectContaining({ code: 'bad_delegation' }))
    expect(fresh.net.runtime().identity.pinnedRootKey(self.user)).toBeUndefined()
    expect(fresh.spaces.private.state(created.descriptor.id)).toBeUndefined()
    await fresh.spaces.discover(space.space, created.descriptor.id)
    expect(fresh.spaces.private.state(created.descriptor.id)?.control.participants).toContain(bot)
    expect(fresh.net.runtime().identity.pinnedRootKey(self.user)).toBeUndefined()
    await fresh.spaces.client.subscribe(created.descriptor.id)
    const message = host.spaces.client.post(
      created.descriptor.id,
      'Foreign audience historical plaintext'
    )
    await host.spaces.flush(space.space)
    await vi.waitFor(() =>
      expect(fresh.spaces.store.getById(created.descriptor.id, message)).toBeDefined()
    )
    expect(
      fresh.spaces.private.open(
        created.descriptor.id,
        fresh.spaces.store.getById(created.descriptor.id, message)!
      )
    ).toEqual({ text: 'Foreign audience historical plaintext' })
    // Historical evidence gives display/decryption authority only; the separately reviewed CURRENT audience path is still required for writes.
    expect(() =>
      fresh.spaces.private.seal(created.descriptor.id, 'message.posted', {
        text: 'Requires current participant proof'
      })
    ).toThrow(expect.objectContaining({ code: 'meta_stale' }))
    if (mode !== 'live') fresh.spaces.client.disconnect(space.space)
    const follower = profile(),
      invite = (await executor.net.request('bridge.invite', {})) as { invite: string }
    await follower.net.request('bridge.join', {
      invite: invite.invite,
      name: 'Foreign new participant node'
    })
    await vi.waitFor(() =>
      expect(
        JSON.parse(
          Buffer.from(
            host.net.runtime().identity.roster(self.user)!.payload,
            'base64url'
          ).toString()
        ).nodes
      ).toHaveLength(2)
    )
    const failures: string[] = []
    if (mode === 'live')
      fresh.spaces.session(space.space)!.onClosed((error) => {
        if (error && 'code' in error) failures.push(String(error.code))
      })
    host.spaces.private.rewrap(created.descriptor.id, follower.net.runtime().identity.self()!.node)
    await host.spaces.flush(space.space)
    const snapshot = vi.spyOn(fresh.spaces.store, 'beginSnapshot')
    if (mode === 'snapshot') {
      // Fault fixture: require the actual wire snapshot while retaining its signed source prefix.
      host.net
        .runtime()
        .db.database.prepare('UPDATE net_streams SET retained=head WHERE id=?')
        .run(created.descriptor.id)
      expect(
        host.spaces.store.snapshotReason(
          created.descriptor.id,
          fresh.spaces.store.cursor(created.descriptor.id)
        )
      ).toBe('cursorTooOld')
    }
    if (mode !== 'live') {
      await fresh.spaces.client.connect(space.space)
      fresh.spaces.session(space.space)!.onClosed((error) => {
        if (error && 'code' in error) failures.push(String(error.code))
      })
      await fresh.spaces.client.subscribe(created.descriptor.id)
    }
    if (mode === 'snapshot')
      expect(snapshot).toHaveBeenCalledWith(
        created.descriptor.id,
        host.spaces.store.head(created.descriptor.id)
      )
    else
      expect(snapshot.mock.calls.some(([stream]) => stream === created.descriptor.id)).toBe(false)
    await vi.waitFor(
      () =>
        expect(
          fresh.spaces.private
            .state(created.descriptor.id)
            ?.control.wrapped.some((w) => w.node === follower.net.runtime().identity.self()!.node)
        ).toBe(true),
      { timeout: 2000 }
    )
    expect(failures).toEqual([])
  },
  20000
)

it('rejects an authenticated Space member outside the private audience and rejects cached discovery after removal and cross-Space substitution', async () => {
  const host = profile(),
    member = profile(),
    outsider = profile()
  for (const p of [host, member, outsider]) {
    await p.net.request('net.init', { listen: true })
    await p.net.request('net.protect', { passphrase: 'discovery-fixture' })
  }
  const space = host.spaces.host.create({ name: 'Discovery ACL' }),
    other = host.spaces.host.create({ name: 'Other Space' }),
    channel = host.spaces.host.createChannel(space.space, 'general')
  for (const p of [member, outsider]) {
    await p.spaces.client.join(
      p.spaces.client.prepareJoin(host.spaces.host.invite(space.space).text)
    )
    await p.spaces.client.connect(space.space)
  }
  const owner = host.net.runtime().identity.self()!,
    recipient = member.net.runtime().identity.self()!,
    created = host.spaces.private.prepareCreation(space.space, channel, [
      owner.user,
      recipient.user
    ])
  await host.spaces.private.publishCreation(created.descriptor.id)
  for (const p of [member, outsider]) await p.spaces.client.subscribe(channel)
  await expect(outsider.spaces.discover(space.space, created.descriptor.id)).rejects.toMatchObject({
    code: 'forbidden'
  })
  expect(outsider.spaces.store.getStream(created.descriptor.id)).toBeUndefined()
  const session = member.spaces.session(space.space)!,
    head = member.spaces.meta.state(space.space)!.applied
  await expect(
    session.discoverSpaceStream!(other.space, created.descriptor.id, head)
  ).rejects.toMatchObject({ code: 'meta_stale' })
  await member.spaces.discover(space.space, created.descriptor.id)
  const oldProof = await session.discoverSpaceStream!(space.space, created.descriptor.id, head)
  host.spaces.private.rotate(created.descriptor.id, [owner.user])
  await host.spaces.flush(space.space)
  await expect(member.spaces.discover(space.space, created.descriptor.id)).rejects.toMatchObject({
    code: 'forbidden'
  })
  // Local retained proof remains display history, while actual current source denies subscription/access: the owner
  // refuses that stream with `forbidden`, as for a block, and keeps the connection up for everything else.
  await expect(member.spaces.client.subscribe(created.descriptor.id)).rejects.toMatchObject({
    code: 'forbidden'
  })
  expect(oldProof.controllerEvents).toHaveLength(1)
}, 20000)
