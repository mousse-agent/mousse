/**
 * Copy a link, open it anywhere (`docs/plans/computer-ids.md`, slice 6, flows 2 and 6): what Copy link writes on one
 * computer, and what the same text opens on each of three in-process computers proven to each other with real hellos.
 * C was never paired with B.
 */
import { describe, expect, it } from 'vitest'
import { agentThreadRefLink, openThreadRef, outgoingThreadId, refTargetsToIds, threadRefLinkOf, type ThreadRefPlaces } from '../../src/mms/refs/threadRefs'
import { outgoingMessageText, qualifyRoutedResult } from '../../src/shared/bridge/routedIds'
import { parseRef, type Ref } from '../../src/shared/ref'
import { parseThreadLink } from '../../src/shared/threadLink'
import { qualifyId } from '../../src/shared/threadRef'
import { three, type Computer } from './threeComputers'

/** Where references open on `c`: its key, its pairings, all online, and its old networking's self id. */
function places(c: Computer, options: { networking?: 'on' | 'off' | 'no storage'; deleted?: string[] } = {}): ThreadRefPlaces {
  return {
    self: () => c.id,
    selfNode: () => `nod_${'s'.repeat(26)}`,
    computers: () => (options.networking === 'no storage' ? undefined : c.computers),
    online: () => options.networking !== 'off' && options.networking !== 'no storage',
    deletedHere: (id) => options.deleted?.includes(id) ?? false
  }
}

/** The reference a copied link names, as a chat or the composer reads it back. */
function pasted(link: string): Ref {
  const id = parseThreadLink(`Pasted: ${link}`.slice('Pasted: '.length))
  return parseRef(id)!
}

describe('a link copied on A', () => {
  it('names A and the thread, and opens on A here and on B and C through their own pairing with A', async () => {
    const { a, b, c } = await three()
    const link = threadRefLinkOf(places(a), 'thread-1')
    expect(link).toBe(`mousse://thread/${a.id}:thread-1`)
    // A window that qualified its own thread with the old networking's self id copies the same link.
    expect(threadRefLinkOf(places(a), qualifyId(`nod_${'s'.repeat(26)}`, 'thread-1'))).toBe(link)

    const ref = pasted(link)
    expect(openThreadRef(places(a), ref)).toEqual({ threadId: 'thread-1' })
    expect(openThreadRef(places(b), ref)).toEqual({
      threadId: qualifyId(b.rows.get('A')!, 'thread-1'),
      notFound: "Deleted, or A desk doesn't share it with this device."
    })
    expect(openThreadRef(places(c), ref)).toEqual({
      threadId: qualifyId(c.rows.get('A')!, 'thread-1'),
      notFound: "Deleted, or A desk doesn't share it with this device."
    })
  })

  it('gives an agent’s thread tools the same link once another computer is paired on the new networking, else the old one', async () => {
    const { a, b } = await three()
    const old = `nod_${'v'.repeat(26)}`
    // B is paired with A on the new networking and names A by an id of its own: A's thread is named by A's id.
    expect(agentThreadRefLink(places(a), 'thread-1', () => [a.rows.get('B')!])).toBe(`mousse://thread/${a.id}:thread-1`)
    expect(openThreadRef(places(b), pasted(`mousse://thread/${a.id}:thread-1`))).toMatchObject({ threadId: qualifyId(b.rows.get('A')!, 'thread-1') })
    // A thread on B, by B's id.
    expect(agentThreadRefLink(places(a), qualifyId(a.rows.get('B')!, 'thread-2'), () => [a.rows.get('B')!])).toBe(`mousse://thread/${b.id}:thread-2`)
    // Only computers of the old networking, which name A by its node, or none: the link as before.
    expect(agentThreadRefLink(places(a), 'thread-1', () => [old])).toBeUndefined()
    expect(agentThreadRefLink(places(a), 'thread-1', () => undefined)).toBeUndefined()
    expect(agentThreadRefLink(places(a), qualifyId(old, 'thread-3'), () => [old])).toBeUndefined()
  })
})

describe('text sent to another computer', () => {
  const SELF = `nod_${'s'.repeat(26)}`
  const OLD = `nod_${'v'.repeat(26)}`
  const link = (id: string) => `mousse://thread/${id}`
  /** What A sends `target` for `text`; A has `thread-1`, and no `gone`. */
  const sent = (a: Computer, target: string, text: string) =>
    outgoingMessageText(text, { node: target, self: SELF, threadHere: (id) => outgoingThreadId(places(a, { deleted: ['gone'] }), target, id) })

  it('names a thread here so that it opens there: by computer id on the new networking, by node on the old one', async () => {
    const { a, b } = await three()
    const toB = sent(a, a.rows.get('B')!, `Read [it](${link('thread-1')}).`)
    expect(toB).toBe(`Read [it](${link(`${a.id}:thread-1`)}).`)
    expect(openThreadRef(places(b), pasted(link(`${a.id}:thread-1`)))).toMatchObject({ threadId: qualifyId(b.rows.get('A')!, 'thread-1') })
    expect(sent(a, OLD, `Read [it](${link('thread-1')}).`)).toBe(`Read [it](${link(`${SELF}:thread-1`)}).`)
  })

  it('leaves a link as written when no thread here has its id, or it names its computer', async () => {
    const { a, b } = await three()
    for (const target of [a.rows.get('B')!, OLD])
      for (const id of ['gone', `${SELF}:thread-1`, `${OLD}:thread-1`, `${a.id}:thread-1`, `${b.id}:thread-1`, 'abc:thread-1', '<id>'])
        expect(sent(a, target, `See ${link(id)}.`), `${id} to ${target}`).toBe(`See ${link(id)}.`)
  })

  it('names a referenced thread in its block and its Thread ID line the same way; its project keeps the node', async () => {
    const { a } = await three()
    const block = (threadId: string, projectId: string) =>
      `[Mousse references data="${encodeURIComponent(JSON.stringify([{ kind: 'thread', threadId, projectId }]))}"]\n- thread: "T"\n  Link: ${link(threadId)}\n  Thread ID: ${threadId}\n  Project ID: ${projectId}\n[/Mousse references]`
    const toB = block(`${a.id}:thread-1`, `${SELF}:p1`)
    expect(sent(a, a.rows.get('B')!, block('thread-1', 'p1'))).toBe(toB)
    // Sent again (an edited queued message), it stays; read back here, it still names A's thread.
    expect(sent(a, a.rows.get('B')!, toB)).toBe(toB)
    expect(qualifyRoutedResult('thread.messages', { messages: [{ id: 'm', role: 'user', content: toB }] }, { node: a.rows.get('B')!, self: SELF }))
      .toEqual({ messages: [{ id: 'm', role: 'user', content: block(`${a.id}:thread-1`, 'p1') }] })
    expect(sent(a, OLD, block('thread-1', 'p1'))).toBe(block(`${SELF}:thread-1`, `${SELF}:p1`))
  })
})

describe('with networking off', () => {
  it('a copied link pastes and opens on this computer; another computer’s says it is offline, by its name', async () => {
    const { a, b } = await three()
    for (const networking of ['off', 'no storage'] as const) {
      const off = places(a, { networking })
      const link = threadRefLinkOf(off, 'thread-1')
      expect(link).toBe(`mousse://thread/${a.id}:thread-1`)
      expect(openThreadRef(off, pasted(link))).toEqual({ threadId: 'thread-1' })
      expect(refTargetsToIds(off, { threadId: `${a.id}:thread-1` })).toEqual({ threadId: 'thread-1' })
    }
    expect(openThreadRef(places(a, { networking: 'off' }), { computer: b.id, id: 'thread-2' })).toEqual({
      failed: { reason: 'offline', sentence: 'B desk is offline.' }
    })
    // No pairing was ever stored: no other computer is one this device is connected to.
    expect(openThreadRef(places(a, { networking: 'no storage' }), { computer: b.id, id: 'thread-2' })).toEqual({
      failed: { reason: 'unknown_computer', sentence: "This is on a computer this device isn't connected to." }
    })
  })
})

describe('a call that names a thread by its reference', () => {
  it('leaves plain and old `nod_` ids as they are', async () => {
    const { a } = await three()
    const params = { threadId: `nod_${'x'.repeat(26)}:thread-1`, sourceThreadId: 'plain' }
    expect(refTargetsToIds(places(a), params)).toBe(params)
  })
})
