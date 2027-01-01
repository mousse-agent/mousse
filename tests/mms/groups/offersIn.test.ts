/**
 * Bots read other channels only where the client and the Group's server both hold an answer to its readers. Inputs: each of
 * them old or new, another version by the next question, a client that starts again, and no answer. Nothing here is real.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { AnsweringClients } from './answeringClient'

const GROUP = 'a'.repeat(32)
let clients: AnsweringClients, groups: GroupService, changed: ReturnType<typeof vi.fn>
const ask = (waits = false) => groups.offersIn(GROUP, 'groups.bots.reply.guarded', waits)

beforeEach(() => {
  clients = new AnsweringClients()
  changed = vi.fn()
  groups = new GroupService('studio', 'profile-root', changed as never, clients.start)
})
afterEach(async () => {
  vi.useRealTimers()
  await groups.close()
})

it.each([
  ['both can', true, true, true], ['a new client, an old server', true, false, false], ['an old client, a new server', false, true, false]
])('%s', async (_, client, server, works) => {
  Object.assign(clients, { client, server })
  expect(await ask()).toBe(works)
})

it('follows a server that is updated or rolled back, and a client that starts again as another version', async () => {
  clients.server = false
  expect(await ask()).toBe(false)
  clients.server = true
  expect(await ask()).toBe(true)
  clients.server = false
  expect(await ask()).toBe(false)
  clients.server = true
  clients.client = false
  clients.die()
  expect(await ask()).toBe(false)
})

it('has no yes without a Group, and asks no server then', async () => {
  expect(await groups.offersIn(undefined, 'groups.bots.reply.guarded')).toBe(false)
  expect(clients.asked).toEqual([])
})

it('does not take silence for an answer', async () => {
  clients.away = true
  await expect(ask()).rejects.toMatchObject({ code: 'unavailable' })
})

it.each([[true, 2], [false, 1]])('starts a client that failed again only for who waits for it: %s', async (waits, starts) => {
  vi.useFakeTimers()
  clients.failing = 1
  await expect(ask(waits)).rejects.toMatchObject({ code: 'unavailable' })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(clients.starts).toBe(starts)
  expect(changed.mock.calls.filter(([reason]) => reason === 'list')).toHaveLength(starts - 1)
})
