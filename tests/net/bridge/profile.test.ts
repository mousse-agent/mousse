import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseMainService } from '../../../src/mms/MousseMainService'
import { newId } from '../../../src/shared/net'
import { dispatchMethod } from '../../../src/mms/protocol/handlers'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
/**
 * What one computer shows reaches the other over the link between two real profiles. Just after they link, both are
 * still syncing, and the first view of a thread takes a few seconds on a busy machine.
 */
const HOP = { timeout: 10_000 }
async function profile() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-profile-')))
  const mms = await MousseMainService.create({
    homeDir: home,
    repoRoot: home,
    headless: true,
    requireOwnership: false
  })
  cleanup.push(
    () => rmSync(home, { recursive: true, force: true }),
    () => mms.stop()
  )
  return mms
}
async function linked() {
  const target = await profile(),
    caller = await profile()
  expect(() => caller.bridge).toThrow(expect.objectContaining({ code: 'disabled' }))
  expect(caller.net.runtime().identity.self()).toBeUndefined()
  await target.net.request('net.init', { listen: true })
  await target.net.request('net.protect', { passphrase: 'bridge-profile-fixture' })
  const invite = (await target.net.request('bridge.invite', {})) as { invite: string }
  await caller.net.request('bridge.join', { invite: invite.invite })
  await caller.net.request('net.protect', { passphrase: 'bridge-caller-fixture' })
  const node = target.net.runtime().identity.self()!.node
  await vi.waitFor(() => expect(caller.net.session(node).state()).toBe('open'), { timeout: 10000 })
  return { target, caller, node }
}

it('composes actual profile backend over direct TLS and keeps one mutation for aliases', async () => {
  const { target, caller, node } = await linked(),
    id = newId('rpc')
  const result = (await caller.bridge.hub.create(node, 'actual remote thread', {
    id,
    idem: 'one-thread'
  })) as { thread: { id: string; name: string } }
  expect(target.threads.getThread(result.thread.id)?.name).toBe('actual remote thread')
  const alias = newId('rpc')
  expect(
    await caller.bridge.hub.create(node, 'actual remote thread', { id: alias, idem: 'one-thread' })
  ).toEqual(result)
  expect(
    target.threads.listAllThreads().filter((thread) => thread.name === 'actual remote thread')
  ).toHaveLength(1)
  expect(await caller.bridge.hub.query(id)).toEqual(result)
  expect(caller.bridge.hub.status(alias).original).toBe(id)
  const rows = target.net
    .runtime()
    .db.database.prepare(
      "SELECT DISTINCT execution FROM net_rpc_aliases WHERE method='threads.create'"
    )
    .all()
  expect(rows).toHaveLength(1)
}, 20000)

it('serves signed real thread snapshots and actual profile metadata events without a model call', async () => {
  const { target, caller, node } = await linked()
  const thread = target.threads.createThread('signed display source'),
    events: unknown[] = [],
    errors: unknown[] = []
  const ref = { nodeId: node, entityId: thread.id }
  const attached = await caller.bridge.hub.attachFor(
    'fixture-connection',
    ref,
    (update) => {
      events.push(update)
    },
    (code) => {
      errors.push(code)
    }
  )
  expect(attached.descriptor.kind).toBe('node.thread')
  expect(
    target.bridge
      .composition()
      .authority!.canRead(
        attached.descriptor.id,
        target.net.session(caller.net.runtime().identity.self()!.node).peer
      )
  ).toBe(true)
  expect(caller.bridge.hub.canReceive(attached.descriptor, caller.net.session(node).peer)).toBe(
    true
  )
  await vi.waitFor(() =>
    expect(
      events.some((update) => (update as { kind?: string }).kind === 'snapshot'),
      JSON.stringify({ events, errors })
    ).toBe(true)
  , HOP)
  await dispatchMethod({ mms: target, globalSequence: () => 0 }, 'threads.rename', {
    threadId: thread.id,
    name: 'updated at target'
  })
  await vi.waitFor(() => expect(JSON.stringify(events)).toContain('updated at target'), HOP)
  await caller.bridge.hub.call(node, 'threads.rename', {
    threadId: thread.id,
    name: 'one remote metadata event'
  })
  await vi.waitFor(() => expect(JSON.stringify(events)).toContain('one remote metadata event'), HOP)
  expect(
    events.filter((update) => {
      const value = update as {
        kind?: string
        type?: string
        data?: { thread?: { name?: string } }
      }
      return (
        value.kind === 'event' &&
        value.type === 'thread.metadata' &&
        value.data?.thread?.name === 'one remote metadata event'
      )
    })
  ).toHaveLength(1)
  expect(caller.bridge.hub.canReceive(attached.descriptor, caller.net.session(node).peer)).toBe(
    true
  )
  caller.bridge.hub.detachOwner('fixture-connection')
}, 20000)

it('closes only the failed authoritative display when its real snapshot exceeds the bound', async () => {
    const { target, caller, node } = await linked(),
      broken = target.threads.createThread('bounded source'),
      healthy = target.threads.createThread('unrelated source')
    const errors: string[] = [],
      views: unknown[] = [],
      healthyViews: unknown[] = []
    await caller.bridge.hub.attachFor(
      'broken-source-owner',
      { nodeId: node, entityId: broken.id },
      (view) => {
        views.push(view)
      },
      (code) => {
        errors.push(code)
      }
    )
    await caller.bridge.hub.attachFor(
      'healthy-source-owner',
      { nodeId: node, entityId: healthy.id },
      (view) => {
        healthyViews.push(view)
      }
    )
    await vi.waitFor(() => {
      expect(views.length).toBeGreaterThan(0)
      expect(healthyViews.length).toBeGreaterThan(0)
    }, HOP)
    const message = {
      id: 'oversized-authoritative-source',
      role: 'assistant' as const,
      content: 'x'.repeat(33 * 1024 * 1024),
      timestamp: new Date().toISOString()
    }
    target.threads.mutateThreadData(broken.id, () => ({ messages: [message] }))
    target.orchestrator.getOrCreateSession(broken.id).messages = [message]
    target.orchestrator.emit('thread-messages', {
      threadId: broken.id,
      messages: [{ ...message, content: 'x'.repeat(49 * 1024) }]
    })
    await vi.waitFor(() => expect(errors).toEqual(['too_large']), HOP)
    expect(caller.net.session(node).state()).toBe('open')
    await target.net.failStream(newId('stream'), 'internal')
    await dispatchMethod({ mms: target, globalSequence: () => 0 }, 'threads.rename', {
      threadId: healthy.id,
      name: 'healthy display still live'
    })
    await vi.waitFor(() =>
      expect(JSON.stringify(healthyViews)).toContain('healthy display still live')
    , HOP)
    caller.bridge.hub.detachOwner('broken-source-owner')
    caller.bridge.hub.detachOwner('healthy-source-owner')
}, 20000)

it('replaces an event too large to send with a fresh snapshot of the thread, and keeps the display open', async () => {
  const { target, caller, node } = await linked(),
    thread = target.threads.createThread('bounded event')
  const errors: string[] = [],
    views: Array<{ kind?: string }> = []
  await caller.bridge.hub.attachFor(
    'event-owner',
    { nodeId: node, entityId: thread.id },
    (view) => {
      views.push(view as { kind?: string })
    },
    (code) => {
      errors.push(code)
    }
  )
  await vi.waitFor(() => expect(views.some((view) => view.kind === 'snapshot')).toBe(true), HOP)
  const snapshots = () => views.filter((view) => view.kind === 'snapshot').length
  const before = snapshots()
  // An event larger than a record may carry (26 MiB): the thread itself is small, so its snapshot carries it.
  target.orchestrator.emit('thread-messages', {
    threadId: thread.id,
    messages: [{ id: 'oversized-event', role: 'assistant' as const, content: 'x'.repeat(26 * 1024 * 1024), timestamp: new Date().toISOString() }]
  })
  await vi.waitFor(() => expect(snapshots()).toBeGreaterThan(before), { timeout: 15_000 })
  await dispatchMethod({ mms: target, globalSequence: () => 0 }, 'threads.rename', { threadId: thread.id, name: 'still live after the large event' })
  await vi.waitFor(() => expect(JSON.stringify(views)).toContain('still live after the large event'), HOP)
  expect(errors).toEqual([])
  expect(caller.net.session(node).state()).toBe('open')
  caller.bridge.hub.detachOwner('event-owner')
}, 30000)
