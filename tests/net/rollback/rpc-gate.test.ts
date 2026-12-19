import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import type { SyncSession } from '../../../src/mms/net/contracts'
import { encodeEnvelope } from '../../../src/mms/net/sync/codec'
import { newId, type StreamDescriptor } from '../../../src/shared/net'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'net-rpc-gate-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const create = (name: string) =>
    MousseMainService.create({
      homeDir: join(root, name),
      repoRoot: root,
      headless: true,
      requireOwnership: false
    })
  const target = await create('target')
  cleanup.push(() => target.stop())
  const caller = await create('caller')
  cleanup.push(() => caller.stop())
  await target.net.request('net.init', { listen: true })
  await target.net.request('net.protect', { passphrase: 'rpc-gate-target' })
  const invite = (await target.net.request('bridge.invite', {})) as { invite: string }
  await caller.net.request('bridge.join', { invite: invite.invite })
  await caller.net.request('net.protect', { passphrase: 'rpc-gate-caller' })
  const node = target.net.runtime().identity.self()!.node
  await vi.waitFor(() => expect(caller.net.session(node).state()).toBe('open'))
  const session = caller.net.session(node),
    thread = target.threads.createThread('Retained Bridge result'),
    id = newId('rpc')
  const result = await session.rpc('threads.get', { threadId: thread.id }, { id, deadlineMs: 5000 })
  expect(await session.rpcResult(id, { deadlineMs: 5000 })).toEqual(result)
  await target.net
    .runtime()
    .rpc.cancel(id, target.net.session(caller.net.runtime().identity.self()!.node).peer)
  const artifact = (await session.rpc(
    'bridge.artifacts.open',
    { forRpcId: newId('rpc'), forMethod: 'bridge.dispatch' },
    { id: newId('rpc'), idem: 'enabled-artifact', deadlineMs: 5000 }
  )) as StreamDescriptor
  expect(artifact.kind).toBe('node.artifact')
  const space = await target.spaces.local.request('spaces.create', { name: 'Independent Spaces' })

  const postSpace = async (connection: SyncSession) => {
    const rt = caller.net.runtime(),
      self = rt.identity.self()!,
      head = target.spaces.meta.position(space.space)!,
      event = newId('event')
    const envelope = encodeEnvelope({
      v: 1,
      minor: 0,
      id: event,
      stream: space.channel,
      type: 'message.posted',
      crit: false,
      author: {
        user: self.user,
        node: self.node,
        keyEpoch: target.net.session(self.node).peer.delegation.keyEpoch
      },
      ts: Date.now(),
      auth: { metaEpoch: head.epoch, metaSeq: head.seq },
      body: { text: 'Spaces on the same session as Bridge' }
    })
    const receipt = await connection.append(
      space.channel,
      event,
      envelope,
      rt.keys.signAsNode(envelope)
    )
    expect(target.spaces.store.getById(space.channel, event)).toMatchObject(receipt)
    expect(connection.state()).toBe('open')
  }
  await postSpace(session)
  expect(
    await session.rpc('authority.transfer.ready', {}, { id: newId('rpc'), deadlineMs: 5000 })
  ).toMatchObject({ protected: true, unlocked: true })
}

it('serves Bridge, Spaces and authority RPCs over one enabled session', fixture, 20000)
