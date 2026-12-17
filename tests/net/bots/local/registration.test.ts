import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { MmsProtocolServer } from '../../../../src/mms/protocol/server'
import { LocalMmsClient } from '../../../../src/mms/protocol/client'
import { newId } from '../../../../src/shared/net'
import { verifyDocument } from '../../../../src/mms/net/identity/crypto'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import type { Roster } from '../../../../src/shared/net'

const closes: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close()
})
async function profile(protect = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bot-add-'))),
    home = join(root, 'home')
  closes.push(() => rmSync(root, { recursive: true, force: true }))
  const main = await MousseMainService.create({
    homeDir: home,
    repoRoot: root,
    headless: true,
    requireOwnership: false
  })
  closes.push(() => main.stop())
  const server = new MmsProtocolServer({ mms: main, ownerToken: 'task-owned-registration' }),
    endpoint = await server.start()
  closes.push(() => server.stop())
  const client = new LocalMmsClient({
    homeDir: home,
    endpoint,
    ownerToken: 'task-owned-registration',
    requestedCapabilities: ['profiles-v1']
  })
  closes.push(() => client.close())
  await client.connect()
  await client.request('profiles.bind', {
    profile: main.getInstallationHost()!.getDefaultProfileId()
  })
  await client.request('net.init', { listen: true, port: 0 })
  if (protect)
    await client.request('net.protect', { passphrase: 'task-owned-registration-protection' })
  return { main, client, rt: main.net.runtime(), spaces: main.spaces }
}
const policy = { steer: { kind: 'owner' as const }, visibility: 'public' as const }

it('registers on a foreign Space over actual authenticated TLS and recovers a lost append ACK using its original only', async () => {
  const host = await profile(),
    member = await profile(),
    space = host.spaces.host.create({ name: 'Foreign registration' })
  await member.spaces.client.join(
    member.spaces.client.prepareJoin(host.spaces.host.invite(space.space).text)
  )
  await member.spaces.client.connect(space.space)
  const input = {
    id: newId('rpc'),
    space: space.space,
    name: 'Foreign actual bot',
    profile: 'chat',
    policy
  }
  let original: Uint8Array | undefined, signature: Uint8Array | undefined
  const dispose = host.spaces.host.onAppend((stream, record) => {
    if (stream !== space.meta || decodeEnvelope(record.envelope).envelope.type !== 'bot.added')
      return
    original = record.envelope
    signature = record.sig
    member.spaces.session(space.space)?.close()
  })
  const first = await member.client.request<any>('bots.add', input)
  dispose()
  expect(original).toBeDefined()
  expect(first.state).toBe('unknown')
  expect(first.delivery.state).toBe('unknown')
  expect(host.spaces.meta.bot(space.space, first.bot)).toBeDefined()
  await member.spaces.client.connect(space.space)
  const retry = await member.client.request<any>('bots.add', input)
  expect(retry).toMatchObject({
    bot: first.bot,
    state: 'registered',
    delivery: { id: first.delivery.id, state: 'sent' }
  })
  const entry = member.rt.outbox.get(first.delivery.id)!
  expect(Buffer.from(entry.envelope)).toEqual(Buffer.from(original!))
  expect(Buffer.from(entry.sig)).toEqual(Buffer.from(signature!))
  expect(entry.attempts).toBe(1)
  const self = member.rt.identity.self()!,
    root = member.rt.keys.rootKey()!
  await vi.waitFor(() =>
    expect(
      verifyDocument<Roster>(host.rt.identity.roster(self.user)!, root, 'roster').bots
    ).toHaveLength(1)
  )
  expect(verifyDocument<Roster>(member.rt.identity.roster()!, root, 'roster').bots).toHaveLength(1)
  expect(
    member.rt.db.database.prepare('SELECT count(*) AS n FROM net_bot_local_registration').get()!.n
  ).toBe(1)
}, 20000)
