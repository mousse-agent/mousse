// @vitest-environment jsdom
/**
 * Reactions to a Group's messages. What goes wrong silently: a pick that shows but was not kept, picks that arrive in
 * another order than they were made, or a pick that takes another one with it.
 * Inputs: a pick that works, fails, or is changed while it is on its way; two on one message; a change of others, live; one,
 * a few and very many people on one emoji; the second click of two.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupMessage } from '../../src/shared/groupMessages'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { fakeBots, installPreload } from './fakeBotsClient'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { createGroupReactions, shownReactions } = await import('../../src/renderer/stores/groupReactions')
const { whoReacted } = await import('../../src/renderer/components/groups/GroupReactions')
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const coded = (code: string) => Object.assign(new Error(), { code })
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const said = (messageId: string, ...reactions: [emoji: string, ...memberIds: string[]][]) =>
  ({ messageId, reactions: reactions.map(([emoji, ...memberIds]) => ({ emoji, memberIds })) }) as GroupMessage

/** The picks of `me` on one message, with every request held until the test answers it. */
function setup(...reactions: [emoji: string, ...memberIds: string[]][]) {
  const calls: { method: string; input: any; answer(value: unknown): Promise<void>; fail(code: string): Promise<void> }[] = []
  let message = said('m1', ...reactions)
  const picks = createGroupReactions(
    ((method: string, input: unknown) =>
      new Promise((resolve, reject) => calls.push({ method, input, answer: (value) => (resolve(value), settle()), fail: (code) => (reject(coded(code)), settle()) }))) as never,
    () => ({ take: async (_groupId, _channelId, read) => void ([message] = await read()) })
  )
  return {
    calls,
    react: (emoji: string, on = true) => void picks.react('g', 'c', 'm1', emoji, on),
    shown: () => shownReactions(message.reactions, picks.store.getState().picks.get('m1'), 'me').map((r) => [r.emoji, ...r.memberIds])
  }
}

it('shows a pick at once, and what the server has again when it fails', async () => {
  const { react, calls, shown } = setup(['👍', 'sam', 'me'])
  react('🎉')
  expect(shown()).toEqual([['👍', 'sam', 'me'], ['🎉', 'me']])
  await calls[0].fail('offline')
  // It may have arrived all the same: only the server says, and the pick is not sent again.
  expect(calls[1]).toMatchObject({ method: 'groups.messages.get', input: { messageIds: ['m1'] } })
  await calls[1].answer({ messages: [said('m1', ['👍', 'sam', 'me'])], gone: [] })
  expect(shown()).toEqual([['👍', 'sam', 'me']])
  expect(calls).toHaveLength(2)
})

it('sends quick picks of one emoji one after another, and only the last one after the first', async () => {
  const { react, calls, shown } = setup()
  react('👍')
  react('👍', false)
  react('👍')
  react('👍', false)
  expect(calls.map((c) => c.input.on)).toEqual([true])
  await calls[0].answer({ message: said('m1', ['👍', 'me']) })
  expect(shown()).toEqual([])
  expect(calls.map((c) => c.input.on)).toEqual([true, false])
  await calls[1].answer({ message: said('m1') })
  expect(shown()).toEqual([])
  expect(calls).toHaveLength(2)
})

it('keeps another pick on the same message when the first is answered', async () => {
  const { react, calls, shown } = setup()
  react('👍')
  react('🎉')
  expect(calls.map((c) => c.input.emoji)).toEqual(['👍', '🎉'])
  await calls[0].answer({ message: said('m1', ['👍', 'me']) })
  expect(shown()).toEqual([['👍', 'me'], ['🎉', 'me']])
})

let host: HTMLElement
let root: Root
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
  const sample = atlasChat(atlas(), { messages: [{ messageId: 'm1', memberId: 'sam', text: 'Posters are up' }] })
  sample.react('m1', 'lee', '👍')
  let fails = false
  const bots = fakeBots()
  installPreload(bots, {
    platformRequest: {
      request: async (method: string, input: never) => {
        if (method === 'groups.react' && fails) throw coded('offline')
        return sample.request(method, input)
      }
    },
    chats: sample.chats
  })
  setBotsClient(bots.client)
  await act(async () => {
    const id = `reactions-${++profile}`
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { id }))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(badges()).toEqual([['👍 1, Lee', 'false']]))
  await until(() => expect(useGroupsStore.getState().chat!.store.getState().live).toBe('on'))

  // They take room under the last message, which stays in sight.
  const log = host.querySelector('[role="log"]')!
  Object.defineProperty(log, 'scrollHeight', { value: 1234 })
  await act(async () => sample.react('m1', 'sam', '👍'))
  await until(() => expect(badges()).toEqual([['👍 2, Lee and Sam', 'false']]))
  expect(log.scrollTop).toBe(1234)

  await press('Add reaction')
  await press('React 👍')
  await until(() => expect(badges()).toEqual([['👍 3, You, Lee and Sam', 'true']]))
  expect(host.querySelector('[data-message-id="m1"] [data-reply-action]')).not.toBeNull()

  fails = true
  await press('👍 3, You, Lee and Sam')
  await until(() => expect(badges()).toEqual([['👍 3, You, Lee and Sam', 'true']]))
  expect(sample.messages('atlas', 'design')[0].reactions).toEqual([{ emoji: '👍', memberIds: ['lee', 'sam', 'jo'] }])
  fails = false

  // A second one from beside the first, and mine alone: it goes with a press, and the keyboard stays at the message.
  await press('Add another reaction')
  await press('React ❤️')
  await act(async () => sample.react('m1', 'sam', '🎉'))
  await until(() => expect(badges().map(([label]) => label)).toEqual(['👍 3, You, Lee and Sam', '❤️ 1, You', '🎉 1, Sam']))
  await press('❤️ 1, You')
  expect(document.activeElement?.getAttribute('data-message-id')).toBe('m1')
  // The next emoji is where that one was, and the second click of two lands on it.
  const next = [...host.querySelectorAll<HTMLElement>('[data-message-id="m1"] .group-reaction')].at(-1)!
  expect(next.getAttribute('aria-label')).toBe('🎉 1, Sam')
  await act(async () => void next.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
  await until(() => expect(sample.messages('atlas', 'design')[0].reactions).toEqual([{ emoji: '👍', memberIds: ['lee', 'sam', 'jo'] }, { emoji: '🎉', memberIds: ['sam'] }]))
  expect(badges().at(-1)).toEqual(['🎉 1, Sam', 'false'])
})

it('names who reacted, me first, and counts the rest where the names have an end', () => {
  const people = Array.from({ length: 400 }, (_, i) => `p${i}`)
  expect(whoReacted(['p1'], 'me', (id) => id)).toBe('p1')
  expect(whoReacted(['p1', 'me', 'p2'], 'me', (id) => id)).toBe('You, p1 and p2')
  expect(whoReacted([...people, 'me'], 'me', (id) => id)).toMatch(/^You, p0, p1, .*, p398 and p399$/)
  expect(whoReacted([...people, 'me'], 'me', (id) => id, 3)).toBe('You, p0, p1 and 398 more')
  // One more than fit is named, not counted.
  expect(whoReacted(people.slice(0, 4), 'me', (id) => id, 3)).toBe('p0, p1, p2 and p3')
})
