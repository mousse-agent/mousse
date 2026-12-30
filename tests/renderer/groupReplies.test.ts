// @vitest-environment jsdom
/**
 * The sample replies in the Atlas preview, in the app's own Group page: a reply that lands in the wrong place, twice, or
 * a draft that turns up in another conversation would make the sample a wrong example. Inputs: a reply with and without
 * "Also send to channel", one refused and tried again, one accepted after a refused one, one that lands while another Group or none is open, two on their
 * way at once, the same one sent twice, a close, another channel, another Group, and a quote Reply.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat, posterChat, posterReplies, QUESTION } from '../fixtures/groups/chat'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { ReplyWorkspace, sampleReplies } = await import('../fixtures/groups/replies')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement
let root: Root
let sample: ReturnType<typeof atlasChat>
let profile = 0

const open = (groupId: string, channelId: string) => act(() => useGroupsStore.getState().open(groupId, channelId))
const panel = () => host.querySelector<HTMLElement>('aside[aria-label="Replies"]')
const box = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
const link = () => [...host.querySelectorAll<HTMLElement>('article button')].find((b) => /^\D*\d+ repl/.test(b.textContent!))!
const press = (target: Element) => act(async () => (target as HTMLElement).click())
const times = (label: string, text: string) =>
  [...host.querySelectorAll(`[role="log"][aria-label="${label}"] .group-message-text`)].filter((n) => n.textContent === text).length
const type = (label: string, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(label), text)
    box(label).dispatchEvent(new Event('input', { bubbles: true }))
  })
const enter = (label: string) =>
  act(async () => box(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
const reply = async (text: string, also = false) => {
  await type('Reply', text)
  if (also) await press(panel()!.querySelector('input[type="checkbox"]')!)
  await enter('Reply')
}
/** Whether each message with these words shows as one's own. */
const own = (label: string, text: string) =>
  [...host.querySelectorAll(`[role="log"][aria-label="${label}"] article`)].filter((row) => row.textContent!.includes(text)).map((row) => !!row.querySelector('[data-mousse="user-message"]'))
const onTheirWay = () => host.querySelectorAll('[role="log"] [aria-label="Sending"]').length
const until = (check: () => void) => act(() => vi.waitFor(check))

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  sample = atlasChat(atlas(), { messages: posterChat(Date.now()) })
  const replies = sampleReplies(sample, posterReplies(Date.now()))
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request: sample.request } })
  setBotsClient(bots.client)
  const id = `replies-${++profile}`
  function Window() {
    useProfileGroups(id, true)
    return createElement(ReplyWorkspace, { replies })
  }
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await open('atlas', 'design')
  await until(() => expect(times('#design messages', QUESTION)).toBe(1))
  await press(link())
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
})

it('puts a reply in the panel only, and one also sent to the channel once in each', async () => {
  await reply('The crane.')
  await until(() => expect(link().textContent).toContain('4 replies'))
  expect([times('Replies', 'The crane.'), times('#design messages', 'The crane.')]).toEqual([1, 0])
  await reply('We print the crane.', true)
  await until(() => expect(times('#design messages', 'We print the crane.')).toBe(1))
  expect(times('Replies', 'We print the crane.')).toBe(1)
  // The tick is for one reply.
  await reply('Friday at five?')
  await until(() => expect(link().textContent).toContain('6 replies'))
  expect([times('Replies', 'Friday at five?'), times('#design messages', 'Friday at five?')]).toEqual([1, 0])
})

it('sends a refused reply once to each place when it is tried again', async () => {
  sample.sending = 'fails'
  await reply('We print the crane.', true)
  await until(() => expect(panel()!.querySelector('[role="alert"]')).not.toBeNull())
  expect(times('#design messages', 'We print the crane.')).toBe(0)
  expect(link().textContent).toContain('3 replies')
  sample.sending = 'ok'
  await press(panel()!.querySelector('[role="alert"] button')!)
  await until(() => expect(times('#design messages', 'We print the crane.')).toBe(1))
  expect(times('Replies', 'We print the crane.')).toBe(1)
})

it('keeps the question above a refused reply when a later one is accepted', async () => {
  sample.sending = 'fails'
  await reply('Shall I print it?')
  await until(() => expect(panel()!.querySelector('[role="alert"]')).not.toBeNull())
  sample.sending = 'ok'
  await reply('We print the crane.')
  await until(() => expect(link().textContent).toContain('4 replies'))
  const words = [...panel()!.querySelectorAll('.group-message-text')].map((n) => n.textContent)
  expect(words).toHaveLength(6)
  expect([words[0], ...words.slice(-2)]).toEqual([QUESTION, 'Shall I print it?', 'We print the crane.'])
})

it('keeps the drafts of the channel and its replies apart, through a close, other channels and other Groups', async () => {
  await type('Message #design', 'to all')
  await type('Reply', 'to Sam')
  await act(async () => box('Reply').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  expect(panel()).toBeNull()
  expect(box('Message #design').value).toBe('to all')
  await press(link())
  expect(box('Reply').value).toBe('to Sam')
  for (const groupId of ['atlas', 'second']) {
    await open(groupId, 'general')
    await until(() => expect(box('Message #general').value).toBe(''))
    expect(panel()).toBeNull()
  }
  await open('atlas', 'design')
  await until(() => expect(box('Message #design').value).toBe('to all'))
  expect(panel()).toBeNull()
  await press(link())
  expect(box('Reply').value).toBe('to Sam')
})

it('leaves a quote Reply in the channel’s own box', async () => {
  await type('Reply', 'to Sam')
  const row = [...host.querySelectorAll('[role="log"][aria-label="#design messages"] article')].find((r) => r.textContent!.includes(QUESTION))!
  await press(row.querySelector('.bot-reply-button')!)
  expect(box('Message #design').value).toBe('')
  expect(box('Message #design').closest('.group-input-area')!.querySelector('.composer-reply-text')!.textContent).toBe(`Sam: ${QUESTION}`)
  expect(panel()!.querySelector('.composer-reply')).toBeNull()
  expect(box('Reply').value).toBe('to Sam')
})

it.each<[string, () => Promise<void>]>([
  ['another Group is open', () => open('second', 'general')],
  ['no channel is open', () => act(async () => useGroupsStore.getState().leave())]
])('keeps a reply one’s own when it lands while %s', async (_, away) => {
  sample.sending = 'waits'
  await reply('We print the crane.', true)
  await away()
  await act(async () => sample.release())
  await open('atlas', 'design')
  await until(() => expect(own('#design messages', 'We print the crane.')).toEqual([true]))
  await press(link())
  await until(() => expect(own('Replies', 'We print the crane.')).toEqual([true]))
  expect(link().textContent).toContain('4 replies')
})

it('lets a reply and a channel message on their way at once both land, once each', async () => {
  sample.sending = 'waits'
  await reply('We print the crane.', true)
  await type('Message #design', 'Lunch?')
  await enter('Message #design')
  expect(onTheirWay()).toBe(2)
  await act(async () => sample.release())
  await until(() => expect(onTheirWay()).toBe(1))
  await act(async () => sample.release())
  await until(() => expect(onTheirWay()).toBe(0))
  expect([times('Replies', 'We print the crane.'), times('#design messages', 'We print the crane.')]).toEqual([1, 1])
  expect([times('Replies', 'Lunch?'), times('#design messages', 'Lunch?')]).toEqual([0, 1])
})

it('takes the same message sent again only once, and signs it with this person’s ID in that Group', async () => {
  const message = { groupId: 'second', channelId: 'general', clientMessageId: 'c'.repeat(32), text: 'Hello', mentions: [] }
  const answers = [await sample.request('groups.send', message as never), await sample.request('groups.send', message as never)]
  expect(answers[1]).toEqual(answers[0])
  await open('second', 'general')
  await until(() => expect(own('#general messages', 'Hello')).toEqual([true]))
})
