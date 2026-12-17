/**
 * Copy a link, open it anywhere (`docs/plans/computer-ids.md`, slice 6, flows 2 and 6): what Copy link writes on one
 * computer, and what the same text opens on each of three in-process computers proven to each other with real hellos.
 * C was never paired with B.
 */
import { describe, expect, it } from 'vitest'
import { agentThreadRefLink, openThreadRef, refTargetsToIds, threadRefLinkOf, type ThreadRefPlaces } from '../../src/mms/refs/threadRefs'
import type { NodeId } from '../../src/shared/net'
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

  it('names a thread on B by B, once B is proven: it opens on B here, and C says it is not connected to B', async () => {
    const { a, b, c } = await three()
    const link = threadRefLinkOf(places(a), qualifyId(a.rows.get('B')!, 'thread-2'))
    expect(link).toBe(`mousse://thread/${b.id}:thread-2`)
    expect(openThreadRef(places(b), pasted(link))).toEqual({ threadId: 'thread-2' })
    expect(openThreadRef(places(c), pasted(link))).toEqual({
      failed: { reason: 'unknown_computer', sentence: "This is on a computer this device isn't connected to." }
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
    expect(agentThreadRefLink(places(a), 'thread-1', () => [])).toBeUndefined()
    // One of each: the old computer reads only the old link, and B reads that one by its thread's id, so it stays.
    expect(agentThreadRefLink(places(a), 'thread-1', () => [old, a.rows.get('B')!])).toBeUndefined()
    expect(agentThreadRefLink(places(a), qualifyId(old, 'thread-3'), () => [old])).toBeUndefined()
  })

  it('keeps the old link for a computer whose id is not known yet', async () => {
    const { a } = await three()
    const unproven = `nod_${'u'.repeat(26)}` as NodeId
    expect(threadRefLinkOf(places(a), qualifyId(unproven, 'thread-3'))).toBe(`mousse://thread/${unproven}:thread-3`)
  })

  it('a thread A deleted says so on A', async () => {
    const { a } = await three()
    expect(openThreadRef(places(a, { deleted: ['gone'] }), { computer: a.id, id: 'gone' })).toEqual({
      failed: { reason: 'deleted_here', sentence: 'This thread was deleted.' }
    })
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
  it('goes to the thread here, or to this computer’s pairing with its computer, which the router sends it to', async () => {
    const { a, b, c } = await three()
    expect(refTargetsToIds(places(a), { threadId: `${a.id}:thread-1`, name: 'x' })).toEqual({ threadId: 'thread-1', name: 'x' })
    expect(refTargetsToIds(places(b), { threadId: `${a.id}:thread-1` })).toEqual({ threadId: qualifyId(b.rows.get('A')!, 'thread-1') })
    expect(() => refTargetsToIds(places(c), { threadId: `${b.id}:thread-2` })).toThrow(
      expect.objectContaining({ code: 'unknown_computer', message: "This is on a computer this device isn't connected to." })
    )
  })

  it('leaves plain and old `nod_` ids as they are', async () => {
    const { a } = await three()
    const params = { threadId: `nod_${'x'.repeat(26)}:thread-1`, sourceThreadId: 'plain' }
    expect(refTargetsToIds(places(a), params)).toBe(params)
  })
})
