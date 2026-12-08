import { afterEach, expect, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { getExternalResourceClaims, getExternalResourceClaimsFromFacts } from '../src/mms/lifecycle/LifecycleClaims'
import { OwnershipFacts } from '../src/mms/lifecycle/ResourceInventory'
import { ownedHome } from './support/fixtureGit'

// The ownership pass behind hourly storage cleanup read every thread's records in one synchronous stretch: with about
// 1,200 threads that held the service's main thread for 15 s at a time, and under load past the minute after which the
// app replaces a service that does not answer, ending every running turn.

const roots: string[] = []
const undo: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const release of undo.splice(0)) release()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function profileWithThreads(count: number) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-claims-yield-'))
  roots.push(root)
  const home = join(root, 'profile')
  mkdirSync(home, { recursive: true })
  undo.push(ownedHome(home))
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: home })
  for (let i = 0; i < count; i++) {
    const id = `task-${i}`
    const location = join(home, 'thread-data', id)
    mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id }))
    writeFileSync(join(location, 'messages.json'), '[]')
    store.registerTask({ taskId: id, location })
  }
  return { home, store }
}

const entryName = (n: number) => `${String(n).padStart(16, '0')}.json`
const ref = (n: number) => `refs/mousse/changes/receipt-${n}/before`

/** A receipt in a thread's journal that retains `ref(n)`. */
function writeReceipt(location: string, n: number): void {
  const id = `receipt-${n}`
  writeFileSync(join(location, 'journal', entryName(n)), JSON.stringify({ schemaVersion: 1, sequence: n, operationId: `op-${n}`, operationType: 'change-checkpoint', state: 'completed', createdAt: '2026-11-30T00:00:00.000Z', details: { receipt: { id, kind: 'checkpoint', retainedRefs: [ref(n)] } } }))
}

/**
 * One tree as a bot's home thread makes it: `root` with `children` threads below it (all one step of the pass before),
 * and `entries` receipts in the root's journal (one thread with thousands held the main thread for a second).
 */
function largeTree(children: number, entries: number) {
  const { home, store } = profileWithThreads(0)
  const thread = (id: string, parentTaskId?: string) => {
    const location = join(home, 'thread-data', id)
    mkdirSync(location, { recursive: true })
    writeFileSync(join(location, 'meta.json'), JSON.stringify({ id }))
    writeFileSync(join(location, 'messages.json'), '[]')
    store.registerTask({ taskId: id, location, ...(parentTaskId ? { parentTaskId } : {}) })
    return location
  }
  const root = thread('root')
  for (let i = 0; i < children; i++) thread(`child-${i}`, 'root')
  mkdirSync(join(root, 'journal'))
  for (let n = 1; n <= entries; n++) writeReceipt(root, n)
  return { home, store, root }
}

const refsIn = (claims: Array<{ kind: string; identity: string }>) => claims.filter((claim) => claim.kind === 'git-ref').map((claim) => claim.identity).sort()

/** Counts the event loop's turns until `stop` is called; a pass that never lets it run counts none. */
function loopTurns() {
  let turns = 0
  let stopped = false
  const tick = (): void => { if (stopped) return; turns++; setImmediate(tick) }
  setImmediate(tick)
  return { stop: () => { stopped = true; return turns } }
}

/** Every slice of a yielding pass is used up at once, so it hands the loop a turn at each step it can. */
function everySliceUsedUp(): void {
  const real = performance.now.bind(performance)
  let skew = 0
  vi.spyOn(performance, 'now').mockImplementation(() => real() + (skew += 1_000))
}

test('the pass over every thread lets the service answer between threads, and finds the same claims as the pass that may not wait', async () => {
  const threads = 40
  const { store } = profileWithThreads(threads)
  // Facts already read, as a later round has them: the pass then has nothing of its own to wait for.
  const facts = new OwnershipFacts()
  await getExternalResourceClaims(store, new Set(), facts)
  everySliceUsedUp()
  const turns = loopTurns()
  const claims = await getExternalResourceClaims(store, new Set(), facts)
  // At least one turn per thread inventoried, and more for the folders scanned before.
  expect(turns.stop()).toBeGreaterThanOrEqual(threads)
  const ids = (list: Array<{ id: string }>) => list.map((claim) => claim.id).sort()
  expect(claims.length).toBeGreaterThanOrEqual(threads)
  expect(ids(claims)).toEqual(ids(getExternalResourceClaimsFromFacts(store, new Set(), facts)))
})

test('a thread folder no record owns still refuses when it is found between turns', async () => {
  const { home, store } = profileWithThreads(20)
  const stray = join(home, 'thread-data', 'stray')
  mkdirSync(stray, { recursive: true })
  writeFileSync(join(stray, 'meta.json'), JSON.stringify({ id: 'stray' }))
  everySliceUsedUp()
  const turns = loopTurns()
  await expect(getExternalResourceClaims(store, new Set())).rejects.toThrow(/thread data it does not keep track of/)
  expect(turns.stop()).toBeGreaterThan(0)
  expect(() => getExternalResourceClaimsFromFacts(store, new Set(), new OwnershipFacts())).toThrow(/thread data it does not keep track of/)
})

test('one large tree, with a long journal, lets the service answer between its threads and between journal entries', async () => {
  const children = 40, entries = 60
  const { store } = largeTree(children, entries)
  const facts = new OwnershipFacts()
  await getExternalResourceClaims(store, new Set(), facts)
  everySliceUsedUp()
  const turns = loopTurns()
  const claims = await getExternalResourceClaims(store, new Set(), facts)
  // Two turns per thread (its folder scanned, then its inventory) and one per journal entry. The tree was one step before:
  // a home thread with 341 threads below it, one with 4,674 journal entries, held the main thread for 2.4 s.
  expect(turns.stop()).toBeGreaterThanOrEqual(2 * (children + 1) + entries)
  expect(refsIn(claims)).toEqual(Array.from({ length: entries }, (_, i) => ref(i + 1)).sort())
  const ids = (list: Array<{ id: string }>) => list.map((claim) => claim.id)
  expect(ids(claims)).toEqual(ids(getExternalResourceClaimsFromFacts(store, new Set(), facts)))
})

test('an unreadable journal entry deep in a long journal still refuses, with the same reason as the pass that may not wait', async () => {
  const { store, root } = largeTree(3, 40)
  writeFileSync(join(root, 'journal', entryName(20)), '{"schemaVersion":1,"operationId":')
  everySliceUsedUp()
  const turns = loopTurns()
  const facts = new OwnershipFacts()
  const refused = await getExternalResourceClaims(store, new Set(), facts).then(() => undefined, (error: Error) => error)
  expect(turns.stop()).toBeGreaterThanOrEqual(20)
  expect(refused?.message).toMatch(/Shared ownership cannot be proven for profile test, task root: Cannot establish source/)
  expect(() => getExternalResourceClaimsFromFacts(store, new Set(), facts)).toThrow(refused!.message)
})

test('a journal that changes while the pass waits between its entries is read as it is now by the check made right before a delete', async () => {
  const entries = 40
  const { store, root } = largeTree(3, entries)
  const facts = new OwnershipFacts()
  await getExternalResourceClaims(store, new Set(), facts)
  everySliceUsedUp()
  // Partway through the root's journal, as the service's own work runs between steps: one receipt goes, one is added.
  let turns = 0, changed = false
  const tick = (): void => {
    if (++turns === 30) { rmSync(join(root, 'journal', entryName(35))); writeReceipt(root, entries + 1); changed = true }
    if (turns < 10_000) setImmediate(tick)
  }
  setImmediate(tick)
  await expect(getExternalResourceClaims(store, new Set(), facts)).resolves.toBeInstanceOf(Array)
  expect(changed).toBe(true)
  turns = 10_000
  // The last check, made with nothing awaited before the step it guards, reads the journal as it is now.
  const current = refsIn(getExternalResourceClaimsFromFacts(store, new Set(), facts))
  expect(current).toContain(ref(entries + 1))
  expect(current).not.toContain(ref(35))
})
