import { afterEach, expect, it } from 'vitest'
import { newId } from '../../../../src/shared/net'
import { profile, peer, cleanup } from '../../spaces/host/helpers'
afterEach(cleanup)

it('rebuilds pre-upgrade missing bot history only from retained signed meta evidence', async () => {
  const p = await profile(),
    space = p.host.create({ name: 'Upgrade history' }),
    bot = newId('bot'),
    key = p.keys.createBotKey(bot),
    delegation = p.identity.issueBotDelegation({
      bot,
      key,
      name: 'Upgrade bot',
      hostNode: peer(p).node
    })
  p.host.postMeta(space.space, 'bot.added', {
    record: {
      bot,
      owner: peer(p).user,
      delegation,
      displayName: 'Upgrade bot',
      profile: 'chat',
      policy: { visibility: 'public', steer: { kind: 'everyone' } }
    }
  })
  const at = p.projection.position(space.space)!,
    auth = { metaEpoch: at.epoch, metaSeq: at.seq }
  // Simulate an existing active pre-upgrade projection: current entities exist, new normalized evidence does not.
  p.db.transaction(() => p.db.database.exec('DELETE FROM net_space_meta_bot_history'))
  expect(p.projection.bot(space.space, bot)).toBeDefined()
  expect(p.projection.botAt(space.space, bot, auth)).toBeUndefined()
  expect(() => p.db.transaction(() => p.projection.rebuildBotHistory(space.space))).toThrow(
    expect.objectContaining({ code: 'bad_request' })
  )
  p.projection.rebuildBotHistory(space.space)
  expect(p.projection.botAt(space.space, bot, auth)?.delegation).toEqual(delegation)
  expect(p.store.cursor(space.meta)).toMatchObject({ epoch: auth.metaEpoch, seq: auth.metaSeq })
})
