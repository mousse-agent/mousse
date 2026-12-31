import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serve } from '../../../scripts/groups-bench/client-standin.mjs'
import { idOf, World } from '../../../scripts/groups-bench/world.mjs'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { GroupMessageCache } from '../../../src/mms/groups/messageCache'
import { MessageVault } from '../../../src/mms/groups/messageVault'
import { groupList, unpackCopy } from '../../../src/shared/groupCopy'
import type { GroupForgotten, GroupWatchEvent } from '../../../src/shared/groups'
import { osVault, readable } from './sealedFolder'

/**
 * The messages kept on this computer follow what happens live, and go on after a restart from where they were. Inputs:
 * new words, replies, a removal and what was read, while Mousse runs, while it is closed and while a page is on its way;
 * a stop before the disk was written; a server that went back to an earlier state.
 */
const WHERE = 'Atlas #general'
let home: string, world: InstanceType<typeof World>, codec: ReturnType<typeof osVault>
let running: ReturnType<typeof start>[]
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kept-live-'))
  codec = osVault()
  running = []
  world = new World()
  world.addGroup({ name: 'Atlas', people: ['Jo', 'Sam'] })
  for (let n = 1; n <= 3; n++) world.by('Sam', WHERE, 'say', { text: 'm' + n })
})
afterEach(async () => {
  for (const app of running) await app.stop()
  rmSync(home, { recursive: true, force: true })
})
const group = () => world.state.groups[0]
const place = () => ({ groupId: group().groupId as string, channelId: group().channels[0].channelId as string })
const message = (text: string) => group().channels[0].messages.find((m: { text: string }) => m.text === text).messageId as string

/** Mousse started once more on the same folder. */
function start() {
  let holding: ((op: string) => unknown) | undefined
  const asked: { op: string; input: any }[] = []
  const pipe = { in: new PassThrough(), out: new PassThrough() }
  const client = serve(world, idOf('Jo'), pipe.in, pipe.out, { heard: (op: string, input: unknown) => void asked.push({ op, input }), refuses: (op: string) => holding?.(op) })
  const child = Object.assign(new EventEmitter(), { stdin: pipe.in, stdout: pipe.out, kill: vi.fn(() => (client.stop(), child.emit('close'))) })
  const groups = new GroupService('p', home, vi.fn(), () => child as never)
  const cache = new GroupMessageCache(new MessageVault(join(home, 'cache'), () => codec))
  groups.setMessageCache(cache)
  const forgotten: GroupForgotten[] = []
  cache.onForgotten = (what) => forgotten.push(what)
  const heard: GroupWatchEvent[] = []
  const app = {
    groups, asked, heard, forgotten,
    hold: (hold?: typeof holding) => void (holding = hold),
    async watch() {
      await groups.call('groups.list', {})
      return groups.watch({ groupId: place().groupId, channelIds: [place().channelId] }, 'w', (event) => heard.push(event))
    },
    open: () => groups.call('groups.open', place()),
    texts() {
      const { page } = groups.cached(place())
      return page ? groupList(unpackCopy(page)).map((m) => (m.removed ? 'removed' : m.text) + (m.replies ? ` +${m.replies.count}` : '')) : null
    },
    /** `crash`: without writing what waits for the disk. */
    async stop(crash = false) {
      if (crash) vi.spyOn(cache, 'flush').mockImplementation(() => undefined)
      await groups.close()
    }
  }
  running.push(app)
  return app
}
/** Everything told by now came through the pipe. */
const told = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
const onDisk = () => readable(join(home, 'cache'), codec).map((file) => file.text).join()

it('follows what happens live, and what was removed leaves the disk at once', async () => {
  const app = start()
  await app.watch()
  await app.open()
  expect(onDisk()).toContain('m2')
  world.by('Sam', WHERE, 'edit', { messageId: message('m1'), text: 'new words' })
  world.by('Sam', WHERE, 'say', { text: 'a reply', parentId: message('m3') })
  world.by('Sam', WHERE, 'say', { text: 'm4' })
  world.by('Sam', WHERE, 'remove', { messageId: message('m2') })
  await told()
  expect(app.texts()).toEqual(['new words', 'removed', 'm3 +1', 'm4'])
  expect(onDisk()).not.toContain('m2')
})

it.each([['closed', false], ['stopped before it wrote what came last', true]])('goes on from where it was after Mousse was %s, and is told only what it missed', async (_how, crash) => {
  const first = start()
  await first.watch()
  await first.open()
  world.by('Sam', WHERE, 'say', { text: 'm4' })
  await told()
  await first.stop(crash)
  world.by('Sam', WHERE, 'edit', { messageId: message('m1'), text: 'new words' })
  world.by('Sam', WHERE, 'say', { text: 'm5' })
  const again = start()
  await again.groups.call('groups.list', {})
  expect(again.texts()).toEqual(crash ? ['m1', 'm2', 'm3'] : ['m1', 'm2', 'm3', 'm4'])
  await again.watch()
  const [, clock] = again.asked.find((one) => one.op === 'groups.watch')!.input.places[place().channelId].split('.')
  expect(clock).toBe(crash ? '3' : '4')
  await told()
  expect(again.heard.flatMap((event) => (event.reason === 'messages' ? event.messages.map((m) => m.text) : []))).toEqual(crash ? ['new words', 'm4', 'm5'] : ['new words', 'm5'])
  expect(again.texts()).toEqual(['new words', 'm2', 'm3', 'm4', 'm5'])
  expect(again.asked.map((one) => one.op)).not.toContain('groups.open')
})

it('loses what expired while Mousse was closed as soon as it goes on, on the disk too', async () => {
  const first = start()
  await first.watch()
  await first.open()
  await first.stop()
  world.by('Sam', WHERE, 'expire', { upTo: '2' })
  const again = start()
  await again.watch()
  expect(again.texts()).toEqual(['m3'])
  expect(onDisk()).not.toContain('m2')
})

it('is not put back by a page that was read before a change', async () => {
  const app = start()
  await app.watch()
  await app.open()
  const { promise, resolve } = Promise.withResolvers<void>()
  const old = structuredClone(world.ask(idOf('Jo'), 'groups.history', place()))
  vi.spyOn(world, 'ask').mockReturnValueOnce(old)
  app.hold((op) => (op === 'groups.history' ? promise : undefined))
  const page = app.groups.call('groups.history', place())
  await told()
  world.by('Sam', WHERE, 'say', { text: 'm4' })
  world.state.groups[0].channels[0].messages[0].text = 'new words'
  world.touch(group(), group().channels[0], group().channels[0].messages[0])
  await told()
  resolve()
  expect((await page).messages.map((m) => m.text)).toEqual(['m1', 'm2', 'm3'])
  expect(app.texts()).toEqual(['new words', 'm2', 'm3', 'm4'])
})

it('starts over when its server went back to an earlier state, also for the windows', async () => {
  const first = start()
  await first.watch()
  await first.open()
  await first.stop()
  world.state.era = 'restored'
  group().channels[0].messages.pop()
  Object.assign(group().channels[0], { head: 2, clock: 2 })
  const again = start()
  await again.watch()
  expect(again.texts()).toBeNull()
  expect(again.forgotten).toEqual([place()])
  await again.open()
  expect(again.texts()).toEqual(['m1', 'm2'])
})

it('keeps nothing that was read before anybody watched: what changed in between was not told', async () => {
  const app = start()
  await app.groups.call('groups.list', {})
  await app.open()
  expect(app.texts()).toHaveLength(3)
  world.by('Sam', WHERE, 'edit', { messageId: message('m1'), text: 'new words' })
  await app.watch()
  expect(app.texts()).toBeNull()
})
