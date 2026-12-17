import { afterEach, describe, expect, it } from 'vitest'
import { NO_COMPUTERS, linkedThreadIdHere, threadIdOfHere, unplacedNode, useComputersStore } from '../src/renderer/lib/computers'
import { chipThreadLinks, threadChipLabel, threadChipTokenFor, type ThreadChipRegistry } from '../src/renderer/lib/composerThreadChips'
import { useAppStore } from '../src/renderer/stores/appStore'
import type { Thread } from '../src/shared/types'

/**
 * A link copied on this computer names its thread by this computer's id (`cmp_<this computer>:<id>`). Read back here,
 * with networking on or off, it is that thread: the composer chips a pasted one with its title, as it does a plain link.
 */

const self = 'cmp_t09fxvrp83kvtzbt05b5zsr6aw'
const other = 'cmp_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const node = 'nod_0123456789abcdefghjkmnpqrs'

afterEach(() => {
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState({ threads: [] })
})

describe('a reference to this computer', () => {
  it('names a thread here; one to another computer, and a qualified id, stay as they are', () => {
    const computers = { ...NO_COMPUTERS, selfComputer: self as never, selfNode: node as never }
    expect(threadIdOfHere(`${self}:thread-1`, computers)).toBe('thread-1')
    expect(threadIdOfHere(`${other}:thread-1`, computers)).toBe(`${other}:thread-1`)
    expect(threadIdOfHere(`${node}:thread-1`, computers)).toBe('thread-1')
    expect(threadIdOfHere('thread-1', computers)).toBe('thread-1')
    // Until this computer's id is known, a reference is not taken for a thread here.
    expect(threadIdOfHere(`${self}:thread-1`, NO_COMPUTERS)).toBe(`${self}:thread-1`)
  })

  it('pasted into the composer, becomes the thread’s chip with its title, with networking off', () => {
    useAppStore.setState({ threads: [{ id: 'thread-1', name: 'Link demo thread' } as Thread] })
    // Networking off: no devices, no node; only this computer's id from `net.status`.
    useComputersStore.setState({ ...NO_COMPUTERS, selfComputer: self as never })
    expect(threadChipLabel(`${self}:thread-1`)).toEqual({ title: 'Link demo thread' })
    expect(threadChipLabel(`${other}:thread-1`)).toBeNull()

    const registry: ThreadChipRegistry = new Map()
    const link = `mousse://thread/${self}:thread-1`
    const chipped = chipThreadLinks(`see ${link} please`, threadChipLabel, (target, label) => {
      const token = threadChipTokenFor(target, label, registry)
      registry.set(token, target)
      return token
    })
    expect(chipped.value).not.toContain('mousse://')
    expect([...registry.values()]).toEqual([link])
  })
})

describe('an older link naming a computer this window doesn’t know', () => {
  const OLD = 'nod_3sgqzw1bm3zhskkjv5bza33apt'
  const desk = 'nod_desk0000000000000000000000'
  const device = { node: desk, name: 'Desk', caps: [], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' } as never
  const read = { ...NO_COMPUTERS, loaded: true }

  it('is unplaced only once the computers were really read: some listed, or threads of other computers routed', () => {
    const threads = [{ id: `${desk}:t-plan`, node: desk }]
    expect(unplacedNode(`${OLD}:t-plan`, { ...read, routed: true }, threads)).toBe(true)
    expect(unplacedNode(`${OLD}:t-plan`, { ...read, listed: [device] }, threads)).toBe(true)
    // Networking off, its key locked, or the read failed: nothing says which computers there are.
    expect(unplacedNode(`${OLD}:t-plan`, read, threads)).toBe(false)
    expect(unplacedNode(`${OLD}:t-gone`, read, threads)).toBe(false)
    // A thread the window lists with that id is still the one the link names, read or not.
    expect(linkedThreadIdHere(`${OLD}:t-plan`, read, threads)).toBe(`${desk}:t-plan`)
    expect(linkedThreadIdHere(`${OLD}:t-plan`, { ...read, routed: true }, threads)).toBe(`${desk}:t-plan`)
  })

  it('reads the window’s threads once per list, however many links ask', () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: `${desk}:t-${i}`, node: desk }))
    let reads = 0
    const threads = new Proxy(rows, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver) } })
    const computers = { ...read, routed: true }
    expect(linkedThreadIdHere(`${OLD}:t-7`, computers, threads)).toBe(`${desk}:t-7`)
    const first = reads
    for (let i = 0; i < 20; i++) {
      linkedThreadIdHere(`${OLD}:t-${i}`, computers, threads)
      unplacedNode(`${OLD}:t-${i}`, computers, threads)
    }
    expect(reads).toBe(first)
  })
})

describe('a reference pasted into a private thread', () => {
  it('is refused when it names another computer, and allowed when it names a thread here', async () => {
    const { threadReferenceRefusal } = await import('../src/renderer/lib/threadReference')
    useAppStore.setState({ threads: [{ id: 'thread-1', name: 'Here' } as Thread] })
    useComputersStore.setState({ ...NO_COMPUTERS, selfComputer: self as never })
    expect(threadReferenceRefusal(`${other}:thread-9`, { privateThread: true })).toBe('A private thread can’t reach threads on your other computers.')
    expect(threadReferenceRefusal(`${self}:thread-1`, { privateThread: true })).toBeNull()
    expect(threadReferenceRefusal(`${other}:thread-9`, { privateThread: false })).toBeNull()
  })
})
