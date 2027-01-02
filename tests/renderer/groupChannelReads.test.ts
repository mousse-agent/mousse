// @vitest-environment jsdom
/**
 * Channel info's list of bots that read across channels, over the service that keeps them. What must not go wrong unseen: a
 * Stop that did not hold (offline, after a restart, when it can't be saved), a read that ended and still shows, or a new
 * approval that does not.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChannelReads } from '../../src/mms/groups/access/ChannelReads'
import type { GroupAccessCalls } from '../../src/shared/groupAccess'
import { atlas } from '../fixtures/groups/atlas'
import { osVault } from '../mms/groups/sealedFolder'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const before = (window as { mousse?: unknown }).mousse

/** The sample Group names things by words, the service by the IDs a Group has. */
const idOf = (name: string) => Buffer.from(name).toString('hex').padEnd(32, '0')
const toIds = <T,>(value: T): T => JSON.parse(JSON.stringify(value), (key, one) =>
  typeof one === 'string' && /Id$/.test(key) ? idOf(one) : Array.isArray(one) && /Ids$/.test(key) ? one.map(idOf) : one) as T
const toNames = <T,>(value: T): T => JSON.parse(JSON.stringify(value).replace(/"([a-f0-9]{32})"/g, (_, id: string) =>
  JSON.stringify(Buffer.from(id.replace(/(00)+$/, ''), 'hex').toString()))) as T

let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>, folder: string
let vault: ReturnType<typeof osVault>
let service: ChannelReads
let online: boolean
let profile = 0
/** The bot that made the Group, as the service tells it. */
let creator: { account: string; creator?: { botId: string; since: number; reads?: true; work?: true }; working?: true } | undefined
/** Bots can read other channels with this Groups client. */
let reading: boolean
/** Holds the answer to the next list back. */
let hold: Promise<void> | undefined
/** The list fails with this code while it is set. */
let refuse: string | undefined

const start = () => (service = new ChannelReads({
  owner: () => 'local', root: join(folder, 'access'), codec: () => vault,
  groups: {
    call: async (method: 'groups.info' | 'groups.channels.info', input: { groupId: string; channelId: string }) => {
      if (!online) throw Object.assign(new Error(), { code: 'offline' })
      return toIds(await api[method](toNames(input) as never))
    }
  } as never
}))
/** Notes answers in #general, which Mina and Jo read, as they do #design. */
const approve = (opId: string) => service.approve({
  account: 'local', groupId: idOf('atlas'), memberId: idOf('mina'), botId: idOf('notes'), channelId: idOf('general'), channelIds: [idOf('design')], also: [], opId
}, () => true)

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const row = () => host.textContent!.includes('Reads across channels')
const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Stop Notes reading #design"]')
const stop = async () => {
  await act(async () => button()!.click())
  await settle()
}
const stopAll = async () => void service.revoke({ groupId: idOf('atlas'), account: 'local', botId: idOf('notes'), channelId: idOf('design') })
async function open(channel = 'general') {
  await act(async () => {
    const id = 'reads-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', channel, 'channel')
    root.render(createElement(GroupWorkspace))
  })
  await settle()
}
const reopen = async (channel?: string) => {
  act(() => root.unmount())
  root = createRoot(host)
  await open(channel)
}

beforeEach(async () => {
  api = atlas()
  // Everyone in #general reads #design.
  api.group.members = api.group.members.filter((one) => one.memberId !== 'sam')
  folder = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'channel-info-'))
  vault = osVault()
  online = true
  hold = undefined
  refuse = undefined
  creator = undefined
  reading = true
  start()
  await approve('one')
  ;(window as { mousse?: unknown }).mousse = {
    platformRequest: {
      request: async (method: string, input: never) => {
        if (method === 'groups.access.list') {
          if (refuse) throw Object.assign(new Error(), { code: refuse })
          const answer = toNames(service.list(idOf((input as { groupId: string }).groupId)))
          const wait = hold
          hold = undefined
          await wait
          return { ...answer, ...(reading ? { reading } : {}) }
        }
        if (method === 'groups.creator.read' && creator) return { ...creator, ...(reading ? { reading } : {}) }
        if (method === 'groups.access.revoke') return service.revoke(toIds(input as GroupAccessCalls['groups.access.revoke'][0]))
        throw Object.assign(new Error(), { code: 'method_not_available' })
      }
    },
    chats: { onGroupsChanged: () => () => undefined }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  ;(window as { mousse?: unknown }).mousse = before
  rmSync(folder, { recursive: true, force: true })
})

it('shows a read in both channels, and Stop ends it offline and for good after a restart', async () => {
  await open('design')
  expect(host.textContent).toContain('Reads this channel for #general')
  await reopen('general')
  expect(host.textContent).toContain('Reads #design')
  online = false
  api.online = () => false
  await act(async () => useGroupsStore.setState({ online: false }))
  await settle()
  expect(button()!.disabled).toBe(false)
  await stop()
  expect(row()).toBe(false)
  start()
  online = true
  api.online = () => true
  // The setup that gave it runs again, and gives nothing back.
  await approve('one')
  await reopen()
  expect(row()).toBe(false)
  expect(service.list(idOf('atlas')).bots).toEqual([])
})

it('says when a Stop could not be saved, though it holds already', async () => {
  await open()
  vault.osProtected = () => false
  await stop()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('couldn’t save it')
  expect(service.list(idOf('atlas')).bots).toEqual([])
  vault = osVault()
  const retry = [...host.querySelectorAll('button')].find((one) => one.textContent === 'Try again')!
  await act(async () => retry.click())
  await settle()
  expect(row()).toBe(false)
  // Now it holds after a restart too.
  start()
  expect(service.list(idOf('atlas')).bots).toEqual([])
})

it('says when what is kept can’t be opened instead of hiding it, and shows it again after Try again', async () => {
  refuse = 'unprotected'
  await open()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Can’t open what your bots may read of other channels')
  expect(button()).toBeNull()
  // Still not readable: it keeps saying so.
  const retry = () => [...host.querySelectorAll('button')].find((one) => one.textContent === 'Try again')!
  await act(async () => retry().click())
  await settle()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Can’t open')
  refuse = undefined
  await act(async () => retry().click())
  await settle()
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(button()).not.toBeNull()
  // Shown, then not readable on the next read: that is said too, not left out.
  refuse = 'storage_unavailable'
  await reopen()
  expect(button()).toBeNull()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Can’t open')
})

it('says nothing of reads across channels with a service that keeps none, or while the list is refused for now', async () => {
  for (const code of ['method_not_available', 'unavailable']) {
    refuse = code
    await reopen()
    expect(row()).toBe(false)
  }
  // Readable again with the next change: it shows by itself.
  refuse = undefined
  await act(async () => useGroupsStore.setState({ online: false }))
  await act(async () => useGroupsStore.setState({ online: true }))
  await settle()
  expect(button()).not.toBeNull()
})

it('shows a new approval after a Stop, and stops that one too', async () => {
  await open()
  await stop()
  await approve('two')
  await reopen()
  expect(button()).not.toBeNull()
  await stop()
  expect(row()).toBe(false)
})

it('never lets an earlier answer show what was stopped since', async () => {
  await open()
  let go = () => {}
  hold = new Promise((resolve) => (go = resolve))
  // The Group changed, so the list is read again, and that answer is late.
  api.group.revision = '9007199254740994'
  await act(async () => useGroupsStore.getState().reread())
  await settle()
  expect(hold).toBeUndefined()
  await stop()
  go()
  await settle()
  expect(service.list(idOf('atlas')).bots).toEqual([])
  expect(row()).toBe(false)
})

it('names the bot that made the Group in each channel, for the account it is for, and leads to where that ends', async () => {
  creator = { account: 'local', creator: { botId: 'notes', since: 0, reads: true } }
  await stopAll()
  await open('design')
  expect(host.textContent).toContain('Reads every channel you can')
  const { useGroupSection } = await import('../../src/renderer/components/groups/groupSection')
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Manage what Notes can do in this Group"]')!.click())
  await settle()
  expect(useGroupSection.getState().section).toBe('bots')
  creator = { ...creator, account: 'someone' }
  await reopen('design')
  expect(row()).toBe(false)
})

it('says of each that it doesn’t work yet while it does not, with a Stop that works, and comes back by itself', async () => {
  creator = { account: 'local', creator: { botId: 'notes', since: 0, reads: true } }
  reading = false
  await open()
  expect(host.textContent).toContain('May read #design, but that doesn’t work yet')
  expect(host.textContent).toContain('May read every channel you can, but that doesn’t work yet')
  expect(host.textContent).not.toMatch(/Reads (#design|every)/)
  reading = true
  await reopen()
  expect(host.textContent).toContain('Reads #design')
  expect(host.textContent).toContain('Reads every channel you can')
  reading = false
  await reopen()
  await stop()
  expect(button()).toBeNull()
  expect(service.list(idOf('atlas')).bots).toEqual([])
})

it('names no bot as a reader of all channels whose owner never said yes to that', async () => {
  creator = { account: 'local', creator: { botId: 'notes', since: 0 } }
  await stopAll()
  await open()
  expect(row()).toBe(false)
})

it.each([[true, true, /read every channel/], [true, false, /propose changes/], [false, true, /propose changes/]])(
  'Group settings say what the bot that made the Group can do now (yes to reading: %s, works: %s)', async (said, works, words) => {
    creator = { account: 'local', creator: { botId: 'notes', since: 0, ...(said ? { reads: true as const } : {}) } }
    reading = works
    const { GroupCreatorPart } = await import('../../src/renderer/components/groups/GroupCreatorPart')
    await act(async () => root.render(createElement(GroupCreatorPart, { groupId: 'atlas', bots: api.group.bots })))
    await settle()
    expect(host.textContent).toMatch(words)
    if (!said || !works) expect(host.textContent).not.toContain('every channel')
    expect(host.textContent).not.toContain('give work')
    expect(host.querySelector('button')!.textContent).toBe('End')
  })

it.each([[true, true], [true, false], [false, true]])('and of giving work only what was said yes to and works (yes: %s, works: %s)', async (said, works) => {
  creator = { account: 'local', creator: { botId: 'notes', since: 0, ...(said ? { work: true as const } : {}) }, ...(works ? { working: true as const } : {}) }
  const { GroupCreatorPart } = await import('../../src/renderer/components/groups/GroupCreatorPart')
  await act(async () => root.render(createElement(GroupCreatorPart, { groupId: 'atlas', bots: api.group.bots })))
  await settle()
  expect(host.textContent!.includes('give work to your bots in other channels')).toBe(said && works)
})

it('keeps a read whose bot left the Group in the list, so that it can still be ended', async () => {
  api.group.bots = api.group.bots.filter((bot) => bot.botId !== 'notes')
  await open()
  const former = host.querySelector<HTMLButtonElement>('[aria-label="Stop former bot reading #design"]')
  expect(host.textContent).toContain('Former bot')
  await act(async () => former!.click())
  await settle()
  expect(service.list(idOf('atlas')).bots).toEqual([])
  expect(row()).toBe(false)
})
