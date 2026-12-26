// @vitest-environment jsdom
/**
 * A bot's question in a Group channel, as each person's window shows it: the answers are in the message itself, one tap
 * sends an answer that names the bot, and only the bot's own word settles it, for everyone.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import type { GroupPage, GroupSend } from '../../src/shared/groups'
import { groupAnswerText, groupQuestionText, groupSettlementText } from '../../src/shared/groupQuestions'
import { atlas } from '../fixtures/groups/atlas'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({ MarkdownPreview: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const hex = (c: string) => c.repeat(32)
const [mina, jo, sam] = ['1', '2', '3'].map(hex)
const question = { question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As last year' }], other: true }

let host: HTMLElement
let root: Root
let api: ReturnType<typeof atlas>
/** The channel, as the server keeps it. */
let log: GroupPage['messages']
let sends: GroupSend[]
/** `lost`: the message arrives, its receipt does not. */
let failSend: boolean | 'lost'
let me: string
let mentions: boolean
let profile = 0

const post = (message: { memberId: string; text: string; botId?: string; mentions?: string[] }) =>
  void log.push({ messageId: String(log.length + 1).padStart(32, '0'), sequence: String(log.length + 1), ...message })
const ask = (over = {}) => post({ memberId: mina, botId: 'notes', text: groupQuestionText({ ...question, ...over }, 'Happy to.') })
const settle = (name: string, answer: string, botId: string | undefined = 'notes') =>
  post({ memberId: mina, ...(botId ? { botId } : {}), text: groupSettlementText({ question: question.question, by: { name, answer } }) })

function Window({ id }: { id: string }) {
  useProfileGroups(id, true)
  const view = useGroupsStore((s) => s.view)
  const chat = useGroupsStore((s) => s.chat)
  return view && chat ? createElement(GroupConversation, { chat, view }) : null
}
const wait = (ms = 10) => act(() => new Promise((resolve) => setTimeout(resolve, ms)))
async function open() {
  await act(async () => {
    const id = `questions-${++profile}`
    useChatsStore.getState().activate(id)
    root.render(createElement(Window, { id }))
  })
  await act(() => vi.waitFor(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0)))
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await wait()
}
const refresh = async () => {
  await act(async () => useGroupsStore.getState().chat!.invalidate())
  await wait()
}
const card = () => host.querySelector<HTMLElement>('.group-question')
const buttons = () => [...(card()?.querySelectorAll('button') ?? [])].map((b) => b.querySelector('.bot-question-label')?.textContent ?? b.textContent)
const click = async (label: string) => {
  const button = [...card()!.querySelectorAll('button')].find((b) => b.textContent!.startsWith(label))!
  await act(async () => button.click())
  await wait()
}

beforeEach(() => {
  api = atlas()
  const ids: Record<string, string> = { mina, jo, sam }
  for (const member of api.group.members) member.memberId = ids[member.memberId]!
  for (const bot of api.group.bots) bot.ownerMemberId = ids[bot.ownerMemberId]!
  log = []
  sends = []
  failSend = false
  me = jo
  mentions = true
  const self = () => ({ myMemberId: me, role: me === mina ? ('owner' as const) : ('member' as const) })
  const request = async (method: string, input: never) => {
    if (method === 'groups.away') return {}
    if (method === 'groups.capabilities') return { capabilities: mentions ? ['groups.send.mentions'] : [] }
    if (method === 'groups.list') {
      const listed = await api['groups.list'](input)
      return { groups: listed.groups.map((g) => ({ ...g, ...self() })) }
    }
    if (method === 'groups.info') return { ...(await api['groups.info'](input)), ...self() }
    if (method === 'groups.channels.info') return api['groups.channels.info'](input)
    if (method === 'groups.open') {
      const { after } = input as { after?: string }
      return { groupId: 'atlas', channelId: 'general', head: String(log.length), messages: log.filter((m) => Number(m.sequence) > Number(after ?? 0)) }
    }
    if (method === 'groups.send') {
      const sent = input as GroupSend
      sends.push(sent)
      if (failSend === 'lost') post({ memberId: me, text: sent.text })
      if (failSend) throw Object.assign(new Error(), { code: 'unavailable' })
      post({ memberId: me, text: sent.text })
      return { ...sent, messageId: log.at(-1)!.messageId, sequence: log.at(-1)!.sequence }
    }
    throw Object.assign(new Error(method), { code: 'unavailable' })
  }
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request } })
  setBotsClient(bots.client)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
  vi.useRealTimers()
})

describe('a bot question in a Group channel', () => {
  it('is answered in the message itself, never above the message box, and a tap names the bot', async () => {
    ask()
    await open()
    expect(card()!.closest('[data-message-id]')).not.toBeNull()
    expect(host.querySelector('.group-input-area .bot-ask-replies, .group-input-area .group-question')).toBeNull()
    expect(host.textContent).toContain('Happy to.')
    expect(host.textContent).not.toContain('To answer, mention me')
    expect(buttons()).toEqual(['Blue', 'Red', 'Other…'])
    await click('Blue')
    expect(sends).toMatchObject([{ groupId: 'atlas', channelId: 'general', mentions: ['notes'], text: groupAnswerText({ question: question.question, answer: 'Blue' }) }])
    // Sent is not yet counted.
    expect(card()!.textContent).toContain('Answer sent. Waiting for Notes…')
    expect(buttons()).toEqual([])
    settle('Jo', 'Blue')
    await refresh()
    expect(card()!.dataset.status).toBe('answered')
    expect(card()!.textContent).toContain('Answered by Jo: Blue')
  })

  it.each([['Mina', mina], ['Jo', jo], ['Sam', sam]])('shows %s the same single answer, once the bot says whose counted', async (_name, person) => {
    me = person
    ask()
    post({ memberId: jo, text: groupAnswerText({ question: question.question, answer: 'Red' }) })
    post({ memberId: mina, text: groupAnswerText({ question: question.question, answer: 'Blue' }) })
    settle('Jo', 'Red')
    settle('Mina', 'Blue')
    await open()
    expect(card()!.textContent).toContain('Answered by Jo: Red')
    expect(card()!.textContent).not.toContain('by Mina')
    expect(buttons()).toEqual([])
  })

  it('shows the same words again as a question of its own, should the bot have lost what it asked', async () => {
    ask()
    settle('Jo', 'Red')
    ask()
    await open()
    const cards = () => [...host.querySelectorAll<HTMLElement>('.group-question')].map((c) => c.dataset.status)
    expect(cards()).toEqual(['answered', 'open'])
    settle('Mina', 'Blue')
    await refresh()
    expect(cards()).toEqual(['answered', 'answered'])
    expect(host.textContent).toContain('Answered by Jo: Red')
    expect(host.textContent).toContain('Answered by Mina: Blue')
  })

  it('is answered only in the last of two open questions with the same words', async () => {
    ask()
    ask()
    await open()
    const [first, last] = [...host.querySelectorAll<HTMLElement>('.group-question')]
    expect(first!.querySelectorAll('button')).toHaveLength(0)
    expect(first!.textContent).toContain('Asked again below.')
    expect(last!.querySelectorAll('button')).toHaveLength(3)
  })

  it('is a question of its own when the same is asked again', async () => {
    ask()
    settle('Jo', 'Red')
    const again = `${question.question} (asked again)`
    ask({ question: again })
    await open()
    const cards = [...host.querySelectorAll<HTMLElement>('.group-question')]
    expect(cards.map((c) => c.dataset.status)).toEqual(['answered', 'open'])
    await act(async () => [...cards[1]!.querySelectorAll('button')].find((b) => b.textContent!.startsWith('Blue'))!.click())
    expect(sends.map((s) => s.text)).toEqual([`> ${again}\n\nBlue`])
  })

  it('waits only for the bot that was answered when two asked the same', async () => {
    ask()
    post({ memberId: mina, botId: 'build', text: groupQuestionText(question) })
    post({ memberId: jo, text: groupAnswerText({ question: question.question, answer: 'Blue' }), mentions: ['build'] })
    await open()
    const cards = [...host.querySelectorAll<HTMLElement>('.group-question')]
    expect(cards.map((c) => c.textContent!.includes('Answer sent.'))).toEqual([false, true])
    // Not known whom it mentions: neither says that it waits.
    log.at(-1)!.mentions = undefined
    log.at(-1)!.messageId = hex('e')
    await open()
    expect(host.textContent).not.toContain('Answer sent.')
  })

  it('stays open for others while someone else’s answer is not confirmed', async () => {
    ask()
    post({ memberId: sam, text: groupAnswerText({ question: question.question, answer: 'Red' }) })
    await open()
    expect(buttons()).toEqual(['Blue', 'Red', 'Other…'])
  })

  it('is not settled by a person or another bot', async () => {
    ask()
    settle('Sam', 'Red', '')
    settle('Sam', 'Red', 'build')
    await open()
    expect(card()!.dataset.status).toBe('open')
    expect(buttons()).toEqual(['Blue', 'Red', 'Other…'])
  })

  it('takes own words in the message, and leaves what is being written in the message box', async () => {
    ask()
    await open()
    const view = useGroupsStore.getState().view!
    await act(async () => useGroupsStore.getState().chat!.edit(view, 'half a message'))
    await click('Other…')
    const field = card()!.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, ' Teal ')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Send')
    expect(sends.map((s) => s.text)).toEqual([groupAnswerText({ question: question.question, answer: 'Teal' })])
    expect([...useGroupsStore.getState().chat!.store.getState().drafts.values()]).toEqual(['half a message'])
  })

  it('sends a failed answer again under the same message ID', async () => {
    ask()
    failSend = true
    await open()
    await click('Blue')
    expect(card()!.textContent).toContain('Your answer may not have been sent. Try again')
    failSend = false
    await click('Blue')
    expect(sends).toHaveLength(2)
    expect(sends[1]!.clientMessageId).toBe(sends[0]!.clientMessageId)
  })

  it('trusts the channel when an answer arrived but its receipt was lost', async () => {
    ask()
    failSend = 'lost'
    await open()
    await click('Blue')
    expect(card()!.textContent).toContain('Answer sent. Waiting for Notes…')
    expect(card()!.textContent).not.toContain('may not have been sent')
    expect(buttons()).toEqual([])
  })

  it('gives the buttons back when the bot never confirms', async () => {
    ask()
    post({ memberId: jo, text: groupAnswerText({ question: question.question, answer: 'Red' }) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    await open()
    expect(buttons()).toEqual([])
    await act(async () => void vi.advanceTimersByTime(20_000))
    expect(card()!.textContent).toContain("Notes hasn't confirmed your answer.")
    expect(buttons()).toEqual(['Blue', 'Red', 'Other…'])
  })

  it('offers no buttons where an answer can’t reach the bot', async () => {
    mentions = false
    ask()
    await open()
    expect(buttons()).toEqual([])
    expect(card()!.textContent).toContain("isn't active in this Group build yet")
  })
})
