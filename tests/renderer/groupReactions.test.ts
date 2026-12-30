// @vitest-environment jsdom
/**
 * Reactions to a Group's messages. What goes wrong silently: a pick that shows but was not kept, an older answer over a
 * newer one, a change nobody reads, or reactions of a channel this person can no longer read.
 * Inputs: a pick that works, fails, or is changed while it is on its way; an answer that is older, comes after a change
 * or after access was lost; a server that refuses, or was restored from a backup; live updates that were away; a Group that says a reaction changed.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupReactions, GroupWatchEvent } from '../../src/shared/groups'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { createGroupReactions, shownReactions } = await import('../../src/renderer/stores/groupReactions')
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const place = { id: 'k', groupId: 'g', channelId: 'c' }
const coded = (code: string) => Object.assign(new Error(), { code })
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const row = (messageId: string, version: string, ...reactions: [emoji: string, ...memberIds: string[]][]): GroupReactions => ({
  messageId,
  version,
  reactions: reactions.map(([emoji, ...memberIds]) => ({ emoji, memberIds }))
})

/** The store with every request held until the test answers it. */
function setup() {
  const calls: { method: string; input: any; answer(value: unknown): Promise<void>; fail(code: string): Promise<void> }[] = []
  const reactions = createGroupReactions(
    ((method: string, input: unknown) =>
      new Promise((resolve, reject) => {
        calls.push({
          method,
          input,
          answer: (value) => (resolve(value), settle()),
          fail: (code) => (reject(coded(code)), settle())
        })
      })) as never,
    () => true
  )
  const read = (...messages: GroupReactions[]) => ({ groupId: 'g', channelId: 'c', messages })
  const shown = (messageId: string) => {
    const entry = reactions.store.getState().channels.get('k')?.get(messageId)
    return entry && shownReactions(entry, 'me').map((r) => [r.emoji, ...r.memberIds])
  }
  return { reactions, calls, read, shown }
}
async function opened(...messages: GroupReactions[]) {
  const all = setup()
  all.reactions.show(place, messages.map((m) => m.messageId))
  await all.calls[0].answer(all.read(...messages))
  return all
}

it('shows a pick at once, and what the server has again when it fails', async () => {
  const { reactions, calls, read, shown } = await opened(row('m1', '1', ['👍', 'sam', 'me']))
  void reactions.react('k', 'm1', '🎉')
  expect(shown('m1')).toEqual([['👍', 'sam'], ['🎉', 'me']])
  await calls[1].fail('offline')
  expect(shown('m1')).toEqual([['👍', 'sam', 'me']])
  // It may have arrived all the same: only the server says, and the pick is not sent again.
  expect(calls[2]).toMatchObject({ method: 'groups.reactions', input: { messageIds: ['m1'] } })
  await calls[2].answer(read(row('m1', '2', ['👍', 'sam'], ['🎉', 'me'])))
  expect(shown('m1')).toEqual([['👍', 'sam'], ['🎉', 'me']])
  expect(calls).toHaveLength(3)
})

it('sends quick picks one after another, and only the last one after the first', async () => {
  const { reactions, calls, shown } = await opened(row('m1', '1'))
  for (const emoji of ['👍', '😂', null]) void reactions.react('k', 'm1', emoji)
  expect(calls.slice(1).map((c) => c.input.emoji)).toEqual(['👍'])
  await calls[1].answer({ ...place, ...row('m1', '2', ['👍', 'me']) })
  expect(shown('m1')).toEqual([])
  expect(calls.slice(1).map((c) => c.input.emoji)).toEqual(['👍', null])
  await calls[2].answer({ ...place, ...row('m1', '3') })
  expect(shown('m1')).toEqual([])
  expect(calls).toHaveLength(3)
})

it('keeps the newer state when an older answer comes late, and reads again what changed during a read', async () => {
  const { reactions, calls, read, shown } = await opened(row('m1', '1'))
  const changed = () => reactions.changed({ groupId: 'g', channelId: 'c', reason: 'reaction', messageId: 'm1' })
  changed()
  void reactions.react('k', 'm1', '👍')
  await calls[2].answer({ ...place, ...row('m1', '10', ['👍', 'me']) })
  changed()
  await calls[1].answer(read(row('m1', '9', ['😢', 'sam'])))
  expect(shown('m1')).toEqual([['👍', 'me']])
  expect(calls[3]).toMatchObject({ method: 'groups.reactions', input: { messageIds: ['m1'] } })
  await calls[3].answer(read(row('m1', '11', ['👍', 'me', 'sam'])))
  expect(shown('m1')).toEqual([['👍', 'me', 'sam']])
})

it('reads a changed message only when it does not have that version yet', async () => {
  const { reactions, calls } = await opened(row('m1', '3'))
  const changed = (version: string) => reactions.changed({ groupId: 'g', channelId: 'c', reason: 'reaction', messageId: 'm1', version })
  changed('3')
  expect(calls).toHaveLength(1)
  changed('10')
  expect(calls).toHaveLength(2)
})

it.each([
  ['the channel is opened again', (r: ReturnType<typeof setup>['reactions']) => (r.hide('k'), r.show(place, ['m1']))],
  ['live updates came back', (r: ReturnType<typeof setup>['reactions']) => r.refresh('k')],
  ['a watch was renewed', (r: ReturnType<typeof setup>['reactions']) => r.changed({ groupId: 'g', channelId: 'c', reason: 'reaction' })]
])('takes the lower version of a server restored from a backup when %s', async (_when, back) => {
  const { reactions, calls, read, shown } = await opened(row('m1', '9', ['👍', 'sam']))
  back(reactions)
  expect(shown('m1')).toEqual([['👍', 'sam']])
  await calls[1].answer(read(row('m1', '4', ['😢', 'lee'])))
  expect(shown('m1')).toEqual([['😢', 'lee']])
})

it('takes no first answer from before a restore once the channel is opened again', async () => {
  const { reactions, calls, read, shown } = setup()
  reactions.show(place, ['m1'])
  reactions.hide('k')
  reactions.show(place, ['m1'])
  await calls[0].answer(read(row('m1', '10', ['👍', 'sam'])))
  expect(shown('m1')).toBeUndefined()
  await calls[1].answer(read(row('m1', '3', ['😢', 'lee'])))
  expect(shown('m1')).toEqual([['😢', 'lee']])
})

it('keeps an answer from before a restore out, whether a read or a pick brings it, and follows live changes after it', async () => {
  const { reactions, calls, read, shown } = await opened(row('m1', '9', ['👍', 'sam']))
  const changed = (version: string) => reactions.changed({ groupId: 'g', channelId: 'c', reason: 'reaction', messageId: 'm1', version })
  changed('10')
  void reactions.react('k', 'm1', '🎉')
  // The server is restored while both are on their way.
  reactions.refresh('k')
  await calls[1].answer(read(row('m1', '10', ['😂', 'sam'])))
  await calls[2].answer({ ...place, ...row('m1', '11', ['🎉', 'me']) })
  expect(shown('m1')).toEqual([['👍', 'sam']])
  await calls[3].answer(read(row('m1', '3', ['😢', 'lee'])))
  expect(shown('m1')).toEqual([['😢', 'lee']])
  // The pick was answered since that read began: it is read once more.
  await calls[4].answer(read(row('m1', '3', ['😢', 'lee'])))
  changed('4')
  await calls[5].answer(read(row('m1', '4', ['😢', 'lee', 'sam'])))
  expect(shown('m1')).toEqual([['😢', 'lee', 'sam']])
  expect(calls).toHaveLength(6)
})

it('drops every answer that comes after access was lost', async () => {
  const { reactions, calls, read } = await opened(row('m1', '1'))
  reactions.refresh('k')
  void reactions.react('k', 'm1', '👍')
  reactions.forget('g', 'c')
  await calls[1].answer(read(row('m1', '2', ['😢', 'sam'])))
  await calls[2].answer({ ...place, ...row('m1', '3', ['👍', 'me']) })
  expect(reactions.store.getState().channels.size).toBe(0)
  expect(calls).toHaveLength(3)
})

it('offers nothing where the server refuses, and does not ask again for each new message', async () => {
  const { reactions, calls, read, shown } = setup()
  reactions.show(place, ['m1'])
  await calls[0].fail('unsupported')
  expect(shown('m1')).toBeUndefined()
  reactions.show(place, ['m1', 'm2'])
  expect(calls).toHaveLength(1)
  // Opened again, its server may have been updated.
  reactions.hide('k')
  reactions.show(place, ['m1', 'm2'])
  await calls[1].answer(read(row('m1', '1'), row('m2', '1')))
  expect(shown('m2')).toEqual([])
})

it('reads every message on screen again after live updates were away, at most 64 at once', async () => {
  const messages = Array.from({ length: 70 }, (_, i) => row('m' + i, '1'))
  const { reactions, calls, read } = setup()
  reactions.show(place, messages.map((m) => m.messageId))
  await calls[0].answer(read(...messages.slice(6)))
  await calls[1].answer(read(...messages.slice(0, 6)))
  reactions.changed({ groupId: 'g', channelId: 'c', reason: 'reaction' })
  await calls[2].answer(read(...messages.slice(6)))
  expect(calls.map((c) => c.input.messageIds.length)).toEqual([64, 6, 64, 6])
})

it('reads only the older messages that were added, and forgets those no longer kept', async () => {
  const { reactions, calls, read, shown } = await opened(row('m3', '1', ['👍', 'sam']))
  reactions.show(place, ['m1', 'm2', 'm3'])
  expect(calls.slice(1).map((c) => c.input.messageIds)).toEqual([['m1', 'm2']])
  await calls[1].answer(read(row('m1', '1'), row('m2', '1')))
  reactions.keep('k', ['m2', 'm3'])
  expect([shown('m1'), shown('m2'), shown('m3')]).toEqual([undefined, [], [['👍', 'sam']]])
  expect(calls).toHaveLength(2)
})

let host: HTMLElement
let root: Root
let push: ((event: GroupWatchEvent) => void) | undefined
let profile = 0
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
function Window({ id }: { id: string }) {
  useProfileGroups(id, true)
  const view = useGroupsStore((s) => s.view)
  const chat = useGroupsStore((s) => s.chat)
  return view && chat ? createElement(GroupConversation, { chat, view }) : null
}
const badges = () => [...host.querySelectorAll('[data-message-id="m1"] .group-reaction')].map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-pressed')])
const until = (check: () => void) => act(() => vi.waitFor(check))
// Read, not selected: jsdom does not find an emoji in a selector.
const press = (name: string) =>
  act(async () => [...host.querySelectorAll<HTMLElement>('[data-message-id="m1"] button')].find((b) => b.getAttribute('aria-label') === name)!.click())

it('follows the reactions of others in the open channel, sets one from the picker, and takes a failed one back', async () => {
  const sample = atlasChat(atlas(), { messages: [{ messageId: 'm1', sequence: '1', memberId: 'sam', text: 'Posters are up' }] })
  sample.react('m1', 'lee', '👍')
  let fails = false
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: {
      request: async (method: string, input: never) => {
        if (method === 'groups.capabilities') return { capabilities: ['groups.list', 'groups.watch', 'groups.reactions', 'groups.react'] }
        if (method === 'groups.watch') {
          const { groupId, channelIds } = input as { groupId: string; channelIds: string[] }
          return { groupId, channels: channelIds.map((channelId) => ({ channelId, head: '1' })) }
        }
        if (method === 'groups.react' && fails) throw coded('offline')
        return sample.request(method, input)
      }
    },
    chats: { onGroupWatch: (fn: typeof push) => ((push = fn), () => (push = undefined)) }
  })
  setBotsClient(bots.client)
  await act(async () => {
    const id = `reactions-${++profile}`
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { id }))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(badges()).toEqual([['👍 1', 'false']]))
  await until(() => expect(useGroupsStore.getState().chat!.store.getState().live).toBe('on'))

  // They take room under the last message, which stays in sight.
  const log = host.querySelector('[role="log"]')!
  Object.defineProperty(log, 'scrollHeight', { value: 1234 })
  sample.react('m1', 'sam', '👍')
  await act(async () => push!({ groupId: 'atlas', channelId: 'design', reason: 'reaction', messageId: 'm1' }))
  await until(() => expect(badges()).toEqual([['👍 2', 'false']]))
  expect(log.scrollTop).toBe(1234)

  await press('Add reaction')
  await press('React 👍')
  await until(() => expect(badges()).toEqual([['👍 3', 'true']]))
  expect(host.querySelector('[data-message-id="m1"] [data-reply-action]')).not.toBeNull()

  fails = true
  await press('👍 3')
  await until(() => expect(badges()).toEqual([['👍 3', 'true']]))
  expect(sample.reactionsOf('m1').reactions).toEqual([{ emoji: '👍', memberIds: ['lee', 'sam', 'jo'] }])
})
