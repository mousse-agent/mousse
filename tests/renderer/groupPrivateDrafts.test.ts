// @vitest-environment jsdom
/**
 * Locked drafts on a person's devices. What can go wrong is silent: words lost, words of one conversation in another, or
 * an open draft that leaves this window. Inputs: a box that is open, locked, emptied, unlocked or sent; the same draft
 * changed on two devices; sent or changed elsewhere; an answer that was lost; a service that does not keep drafts, that
 * can't tell, and another account.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PrivateDraftBody } from '../../src/shared/groupPrivateDrafts'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { permissionLog, permissions } from '../fixtures/groups/permissions'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { permissionsChanged } = await import('../../src/renderer/stores/groupPermissions')
const { useOtherDrafts } = await import('../../src/renderer/stores/privateDrafts')
const { registerQuote } = await import('../../src/renderer/lib/composerQuotes')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
const { draftText, draftTo, joinDrafts } = await import('../../src/renderer/components/groups/groupMentions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, service: ReturnType<typeof permissions>
let profile = 0
const KEY = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'
const until = (check: () => void, timeout = 3000) => act(() => vi.waitFor(check, { timeout, interval: 20 }))
const later = (ms = 900) => act(() => new Promise((resolve) => setTimeout(resolve, ms)))
const view = () => useGroupsStore.getState().view!
const chat = () => useGroupsStore.getState().chat!
const key = () => chat().key(view())
const write = (text: string) => act(async () => chat().edit(view(), text))
const lock = (botIds: string[] | undefined) => act(async () => chat().lock(view(), botIds && { memberIds: [], botIds }))
/** What the channel's box holds, and for whom. */
const box = () => {
  const draft = chat().store.getState().drafts.get(key())
  return draft === undefined ? undefined : { text: draftText(draft), to: draftTo(draft)?.botIds }
}
const kept = () => service.drafts().map(({ draft }) => [draft.text, draft.botIds])
const saves = () => service.calls.filter((c) => c.method === 'groups.private.drafts.save').map((c) => c.input as { opId: string; replaces: string | null; draft: PrivateDraftBody | null })
/** The person's other device does this. */
let other = 0
async function elsewhere(replaces: string | null, text: string | null, botIds = ['scout']) {
  const id = 'other-' + ++other
  service.edits.push({
    groupId: 'atlas', channelId: 'design', opId: id, replaces,
    draft: text === null ? null : { locked: true, text, mentions: [], memberIds: [], botIds, audienceVersion: 1 }
  })
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'private' }))
  return id
}

async function start(without: string[] = []) {
  const api = atlas()
  const sample = atlasChat(api, { messages: permissionLog(Date.now()) })
  service = permissions(api, 'priya')
  service.offered = service.offered.filter((m) => !without.includes(m))
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request: async (method: string, input: never) => {
    if (method === 'groups.capabilities') return { capabilities: ['groups.list', ...service.offered] }
    if (method === 'groups.hosted.state') return { available: false, linked: false, groupsOwner: 'priya', recoveryScope: '', displayName: '' }
    return service.offered.includes(method as never) ? service.request(method, input) : sample.request(method, input)
  } } } as never)
  setBotsClient(bots.client)
  const id = `drafts-${++profile}`
  const Window = () => (useProfileGroups(id, true), createElement(ChatWorkspace))
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(host.textContent).toContain('I can take the notes on Friday.'))
  await until(() => expect(chat().store.getState().owner).toBe('priya'))
  if (!without.length) await until(() => expect(service.calls.some((c) => c.method === 'groups.private.drafts.list')).toBe(true))
}
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it('keeps a locked draft with whom it is for, and never an open one', async () => {
  await start()
  await write('An open thought')
  await later()
  expect(saves()).toEqual([])
  await write('')
  await lock(['scout'])
  await write('My budget is 4000')
  await until(() => expect(kept()).toEqual([['My budget is 4000', ['scout']]]))
  expect(saves().every((s) => s.draft?.locked)).toBe(true)
  await write('My budget is 5000')
  await until(() => expect(kept()).toEqual([['My budget is 5000', ['scout']]]))
  // Opened knowingly: the words are the channel's now, and nothing of them stays behind the lock elsewhere.
  await lock(undefined)
  await until(() => expect(kept()).toEqual([]))
  expect(box()).toEqual({ text: 'My budget is 5000', to: undefined })
  await write('My budget is 5000, for everyone')
  await later()
  expect(JSON.stringify(saves())).not.toContain('for everyone')
})

it('keeps the words of a quote in a locked draft, not the pill only this device knows', async () => {
  await start()
  await lock(['scout'])
  await write(registerQuote('The budget is far above what we agreed in March') + ' Is that right?')
  await until(() => expect(kept()).toEqual([['> The budget is far above what we agreed in March\n\nIs that right?', ['scout']]]))
})

it('never saves a draft that holds a key, nor lets another device take its box, and saves again once it is out', async () => {
  await start()
  await lock(['scout'])
  await write('Use this')
  await until(() => expect(kept()).toEqual([['Use this', ['scout']]]))
  await write(`Use this ${KEY}`)
  await later()
  await elsewhere(service.drafts()[0]!.id, 'Changed on my phone')
  await later()
  expect(JSON.stringify(service.calls)).not.toContain(KEY)
  expect(box()?.text).toBe(`Use this ${KEY}`)
  await write('Use this instead')
  await until(() => expect(kept().map(([text]) => text)).toContain('Use this instead'))
  expect(JSON.stringify(service.calls)).not.toContain(KEY)
})

it('shows what was written on another device, still locked, and only where nothing is in the way', async () => {
  await start()
  const first = await elsewhere(null, 'From my phone')
  await until(() => expect(box()).toEqual({ text: 'From my phone', to: ['scout'] }))
  // Showing it is not a change.
  await later()
  expect(saves()).toEqual([])
  await elsewhere(first, null)
  await until(() => expect(box()?.text ?? '').toBe(''))

  await lock(undefined)
  await write('For the channel')
  await elsewhere(null, 'Private again')
  await later(100)
  expect(box()).toEqual({ text: 'For the channel', to: undefined })
})

it('keeps both when the same draft was changed on two devices, each for its own people', async () => {
  await start()
  const first = await elsewhere(null, 'Draft')
  await until(() => expect(box()?.text).toBe('Draft'))
  await write('Draft, from here')
  await elsewhere(first, 'Draft, for Ledger', ['ledger'])
  await until(() => expect(kept()).toEqual([['Draft, for Ledger', ['ledger']], ['Draft, from here', ['scout']]]))
  expect(box()).toEqual({ text: 'Draft, from here', to: ['scout'] })
  await until(() => expect(useOtherDrafts.getState().others.get(key())?.map((d) => d.draft.text)).toEqual(['Draft, for Ledger']))

  await act(async () => [...document.body.querySelectorAll('button')].find((b) => b.textContent === 'Show it')!.click())
  await until(() => expect(box()).toEqual({ text: 'Draft, for Ledger', to: ['ledger'] }))
  await until(() => expect(useOtherDrafts.getState().others.get(key())?.map((d) => d.draft.text)).toEqual(['Draft, from here']))
  expect(kept()).toHaveLength(2)
})

it('leaves what was changed here when the draft it came from was sent on another device', async () => {
  await start()
  const first = await elsewhere(null, 'Question')
  await until(() => expect(box()?.text).toBe('Question'))
  await write('Question, and one more')
  await elsewhere(first, null)
  await until(() => expect(kept()).toEqual([['Question, and one more', ['scout']]]))
  expect(box()?.text).toBe('Question, and one more')
})

it.each(['timeout', 'cannot_check'])('finishes a save that ended in %s as the same save', async (code) => {
  await start()
  await lock(['scout'])
  service.fail.set('groups.private.drafts.save', { code, lost: true })
  await write('Once')
  await until(() => expect(saves()).toHaveLength(1))
  // More is written before the answer is known.
  await write('Once, and more')
  await until(() => expect(kept()).toEqual([['Once, and more', ['scout']]]), 5000)
  const [lost, again, next] = saves()
  expect(again).toEqual(lost)
  expect(next.replaces).toBe(lost.opId)
})

it('takes a sent draft away everywhere', async () => {
  await start()
  await lock(['scout'])
  await write('Send me')
  await until(() => expect(kept()).toHaveLength(1))
  await until(() => expect(host.textContent).toContain('Only you, Scout'))
  await act(async () => host.querySelector('textarea[aria-label="Ask privately"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await until(() => expect(service.calls.some((c) => c.method === 'groups.private.start')).toBe(true))
  await until(() => expect(kept()).toEqual([]))
})

it('gives the next account nothing of it, and saves nothing for them', async () => {
  await start()
  await lock(['scout'])
  await write('Mine alone')
  await act(async () => void chat().identify('somebody-else'))
  service.edits.length = 0
  const before = saves().length
  await later()
  expect(saves()).toHaveLength(before)
  expect(JSON.stringify([...chat().store.getState().drafts])).not.toContain('Mine alone')
})

it('throws nothing away while it is not known whose drafts these are', async () => {
  await start()
  await elsewhere(null, 'From my phone')
  await until(() => expect(box()?.text).toBe('From my phone'))
  await act(async () => void chat().identify(null))
  await later()
  expect(kept()).toEqual([['From my phone', ['scout']]])
  // It changes on the phone meanwhile. Whoever is here may be somebody else.
  await elsewhere(service.edits.at(-1)!.opId, 'Changed on my phone')
  await later(100)
  expect(box()).toBeUndefined()
  await act(async () => void chat().identify('priya'))
  await act(() => useGroupsStore.getState().refresh())
  await until(() => expect(box()?.text).toBe('Changed on my phone'))
  expect(kept()).toEqual([['Changed on my phone', ['scout']]])
})

it('keeps the words in the box when their save is refused, whatever other devices wrote', async () => {
  await start()
  const first = await elsewhere(null, 'Draft')
  await until(() => expect(box()?.text).toBe('Draft'))
  service.fail.set('groups.private.drafts.save', { code: 'stale_revision' })
  await write('Draft, longer')
  await until(() => expect(saves()).toHaveLength(1))
  await elsewhere(first, 'Draft, from my phone')
  await later(200)
  expect(box()?.text).toBe('Draft, longer')
  expect(useOtherDrafts.getState().others.get(key())?.map((d) => d.draft.text)).toEqual(['Draft, from my phone'])
})

it('asks for nothing and sends nothing where the service does not keep drafts', async () => {
  await start(['groups.private.drafts.save'])
  await lock(['scout'])
  await write('Stays in this window')
  await later()
  expect(service.calls.filter((c) => c.method.startsWith('groups.private.drafts'))).toEqual([])
  expect(box()?.text).toBe('Stays in this window')
})

it('joins two drafts only for those who were to read both', () => {
  const draft = (text: string, ...botIds: string[]) => ({ text, mentions: [], to: { memberIds: [], botIds } })
  expect(joinDrafts(draft('a', 'scout', 'ledger'), draft('b', 'ledger'))).toMatchObject({ text: 'a\nb', to: { botIds: ['ledger'] } })
  expect(joinDrafts(draft('a', 'scout'), 'open words')).toMatchObject({ to: { botIds: ['scout'] } })
})
