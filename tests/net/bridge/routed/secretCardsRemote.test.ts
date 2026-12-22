/**
 * A secret card an agent opened on one computer, answered from a window of another of the person's computers. The
 * value goes once to the computer that runs the thread and is kept there; it is in no log, no net.db and no error.
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../../../src/shared/types'
import { MmsListsSource } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { cleanupAll, homeOf, linked } from './routerFixture'

const VALUE = 'routed-typed-secret-Q8vN3pLx27Rk'
type Linked = Awaited<ReturnType<typeof linked>>
let t: Linked

beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

/** Every byte of every net.db file (and its journal) below a daemon's home, as text. */
function netDbText(home: string): string {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (name.startsWith('net.db')) out.push(readFileSync(path).toString('latin1'))
    }
  }
  walk(home)
  return out.join('\n')
}

/** The caller's own list of threads, as a window reads it, with the other computer's rows. */
async function listedRow(id: string): Promise<Thread | undefined> {
  const listed = (await t.dispatch('threads.list', {})) as { threads: Thread[] }
  return listed.threads.find((thread) => thread.id === id)
}

describe('a secret card answered from another computer', () => {
  it('lists, answers and clears the card on both computers, and keeps the value only where the thread runs', async () => {
    const logged: string[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))))
    try {
      const thread = t.thread('Needs a key')
      const id = t.qualified(thread.id)
      // The window has the thread in view: the card's changes reach it live.
      await t.dispatch('threads.focus', { threadId: id })
      await vi.waitFor(() => expect(t.router.attached.state()).toMatchObject([{ threadId: thread.id, attached: true }]))
      const from = t.events.length
      const waiting = t.owner.secretRequests.request(thread.id, { label: 'GitHub token', reason: 'push', name: 'GH_TOKEN' })

      await vi.waitFor(() => {
        expect(t.events.slice(from)).toContainEqual(expect.objectContaining({ type: 'secrets.requests.changed', threadId: id, data: { threadId: id, opened: true } }))
      }, { timeout: 10_000 })
      const { requests } = await t.dispatch('secrets.requests.list', { threadId: id })
      expect(requests).toEqual([expect.objectContaining({ label: 'GitHub token', name: 'GH_TOKEN' })])

      const answered = await t.dispatch('secrets.requests.answer', { threadId: id, requestId: requests[0].requestId, value: VALUE, keep: 'saved' })
      expect(answered).toEqual({ name: 'GH_TOKEN' })
      await expect(waiting).resolves.toMatchObject({ kind: 'stored', name: 'GH_TOKEN' })
      // Kept on the computer that runs the thread, and nowhere on this one.
      expect(t.owner.secretVault.value('GH_TOKEN')).toBe(VALUE)
      expect(t.caller.secretVault.value('GH_TOKEN')).toBeUndefined()
      // The card is gone on the owner, and this window is told so and reads none.
      expect(t.owner.secretRequests.list(thread.id)).toEqual([])
      await vi.waitFor(() => {
        expect(t.events.slice(from).filter((event) => event.type === 'secrets.requests.changed').length).toBeGreaterThanOrEqual(2)
      }, { timeout: 10_000 })
      expect((await t.dispatch('secrets.requests.list', { threadId: id })).requests).toEqual([])

      // An answer sent again is refused as ended, in words without the value.
      const refused = await t.refused(t.dispatch('secrets.requests.answer', { threadId: id, requestId: requests[0].requestId, value: VALUE, keep: 'saved' }))
      expect(refused.code).toBe('not_found')
      expect(JSON.stringify(refused)).not.toContain(VALUE)

      const hash = createHash('sha256').update(VALUE).digest('hex')
      for (const daemon of [t.owner, t.caller]) {
        const stored = netDbText(homeOf.get(daemon)!)
        expect(stored).not.toContain(VALUE)
        expect(stored).not.toContain(hash)
      }
      expect(logged.join('\n')).not.toContain(VALUE)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }, 60_000)

  it('declines from another computer, and finds a request only in the thread the call names', async () => {
    const thread = t.thread('Declined')
    const other = t.thread('Other')
    const waiting = t.owner.secretRequests.request(thread.id, { label: 'Key', reason: 'r' })
    const [{ requestId }] = t.owner.secretRequests.list(thread.id)
    expect((await t.refused(t.dispatch('secrets.requests.decline', { threadId: t.qualified(other.id), requestId }))).code).toBe('not_found')
    expect(t.owner.secretRequests.list(thread.id)).toHaveLength(1)
    expect(await t.dispatch('secrets.requests.decline', { threadId: t.qualified(thread.id), requestId })).toEqual({ ok: true })
    await expect(waiting).resolves.toEqual({ kind: 'declined' })
  }, 60_000)

  it('takes an answer from a window only, never from the command line', async () => {
    const thread = t.thread('Command line')
    void t.owner.secretRequests.request(thread.id, { label: 'Key', reason: 'r' })
    const [{ requestId }] = t.owner.secretRequests.list(thread.id)
    const refused = await t.refused(t.dispatch('secrets.requests.answer', { threadId: t.qualified(thread.id), requestId, value: VALUE, keep: 'thread' }, t.connection('cli-1', 'cli')))
    expect(refused.code).toBe('forbidden')
    expect(t.owner.secretRequests.list(thread.id)).toHaveLength(1)
  }, 60_000)

  it('says a computer from before routed cards needs an update, so the window keeps its "Answer it on" line', async () => {
    const thread = t.thread('Old computer')
    const client = t.client()
    const real = client.versions.bind(client)
    const versions = vi.spyOn(client, 'versions').mockImplementation(async (...args) => {
      const all = await real(...args)
      if (!all) return all
      const old = { ...all }
      for (const method of ['secrets.requests.list', 'secrets.requests.answer', 'secrets.requests.useSaved', 'secrets.requests.decline']) delete old[method]
      return old
    })
    try {
      expect((await t.refused(t.dispatch('secrets.requests.list', { threadId: t.qualified(thread.id) }))).code).toBe('computer_outdated')
    } finally {
      versions.mockRestore()
    }
  }, 60_000)

  it("lists a card left open after the agent's wait on the thread's row, and clears it after the answer", async () => {
    const thread = t.owner.threads.createThread('Left open', undefined, undefined, { started: true })
    const id = t.qualified(thread.id)
    // The agent's wait ends at once; the card stays open for the person.
    await expect(t.owner.secretRequests.request(thread.id, { label: 'Key', reason: 'r', name: 'LEFT_OPEN' }, { timeoutMs: 1 })).resolves.toEqual({ kind: 'waiting' })
    expect(t.owner.secretRequests.waiting(thread.id)).toBe(false)
    // The owner's own window, this computer's window and a phone (`MmsListsSource`) all read it.
    expect(t.owner.threads.listAllThreadsVersioned().threads.find((row) => row.id === thread.id)?.openSecretRequests).toBe(1)
    await vi.waitFor(async () => expect((await listedRow(id))?.openSecretRequests).toBe(1), { timeout: 15_000 })
    expect(new MmsListsSource(t.owner).snapshot().threads.find((row) => row.id === thread.id)?.openSecretRequests).toBe(1)

    const [{ requestId }] = t.owner.secretRequests.list(thread.id)
    await t.dispatch('secrets.requests.answer', { threadId: id, requestId, value: VALUE, keep: 'thread' })
    expect(t.owner.threads.listAllThreadsVersioned().threads.find((row) => row.id === thread.id)?.openSecretRequests).toBeUndefined()
    await vi.waitFor(async () => expect((await listedRow(id))?.openSecretRequests).toBeUndefined(), { timeout: 15_000 })
  }, 60_000)
})
