// @vitest-environment jsdom
/**
 * A question a bot asked in a Group channel while it answered there, as each person's window shows it in the history: what
 * it asked, the choices with their details, and what became of it by the bot's own word. Nobody can answer it any more.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import type { GroupPage } from '../../src/shared/groups'
import { groupQuestionText } from '../../src/shared/groupQuestions'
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
let me: string
let profile = 0

const post = (message: { memberId: string; text: string; botId?: string; mentions?: string[] }) =>
  void log.push({ messageId: String(log.length + 1).padStart(32, '0'), sequence: String(log.length + 1), ...message })
const ask = (over = {}) => post({ memberId: mina, botId: 'notes', text: groupQuestionText({ ...question, ...over }, 'Happy to.') })
const settle = (name: string, answer: string, botId: string | undefined = 'notes') =>
  post({ memberId: mina, ...(botId ? { botId } : {}), text: `> ${question.question}\n\nAnswered by ${name}: ${answer}` })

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
const cards = () => [...host.querySelectorAll<HTMLElement>('.group-question')]
const reply = (memberId: string, answer: string) => post({ memberId, text: `> ${question.question}\n\n${answer}`, mentions: ['notes'] })

beforeEach(() => {
  api = atlas()
  const ids: Record<string, string> = { mina, jo, sam }
  for (const member of api.group.members) member.memberId = ids[member.memberId]!
  for (const bot of api.group.bots) bot.ownerMemberId = ids[bot.ownerMemberId]!
  log = []
  me = jo
  const self = () => ({ myMemberId: me, role: me === mina ? ('owner' as const) : ('member' as const) })
  const request = async (method: string, input: never) => {
    if (method === 'groups.away') return {}
    if (method === 'groups.capabilities') return { capabilities: ['groups.send.mentions', 'groups.bots.reply', 'groups.bots.mentions'] }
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
})

describe('a bot question in a Group channel', () => {
  it('is read in the message itself, with its choices and their details, and offers no answer', async () => {
    ask()
    await open()
    expect(card()!.closest('[data-message-id]')).not.toBeNull()
    expect(host.textContent).toContain('Happy to.')
    expect(host.textContent).not.toContain('To answer, mention me')
    expect(card()!.textContent).toContain('Which colour?')
    expect([...card()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Blue', 'RedAs last year'])
    expect(card()!.dataset.status).toBe('open')
    expect(card()!.querySelectorAll('button, textarea, input')).toHaveLength(0)
    expect(host.querySelector('.group-input-area .bot-ask-replies, .group-input-area .group-question')).toBeNull()
  })

  it.each([['Mina', mina], ['Jo', jo], ['Sam', sam]])('shows %s whose answer counted, with what everyone wrote', async (_name, person) => {
    me = person
    ask()
    reply(jo, 'Red')
    reply(mina, 'Blue')
    settle('Jo', 'Red')
    settle('Mina', 'Blue')
    await open()
    expect(card()!.dataset.status).toBe('answered')
    expect(card()!.textContent).toContain('Answered by Jo: Red')
    expect(card()!.textContent).not.toContain('by Mina')
    // The bot's word on it stands in the question, not beside it.
    expect(host.textContent!.split('Answered by Jo: Red')).toHaveLength(2)
    expect(host.querySelectorAll('[data-message-id]').length).toBeGreaterThanOrEqual(3)
  })

  it('says so when it was closed without an answer', async () => {
    ask()
    post({ memberId: mina, botId: 'notes', text: `> ${question.question}\n\nClosed without an answer.` })
    await open()
    expect(card()!.textContent).toContain('Closed without an answer.')
  })

  it('keeps the same words asked again apart, each with what became of it', async () => {
    ask()
    settle('Jo', 'Red')
    ask()
    ask()
    await open()
    expect(cards().map((c) => c.dataset.status)).toEqual(['answered', 'answered', 'open'])
    expect(cards()[0]!.textContent).toContain('Answered by Jo: Red')
    expect(cards()[1]!.textContent).toContain('Asked again below.')
    settle('Mina', 'Blue')
    await refresh()
    expect(cards()[2]!.textContent).toContain('Answered by Mina: Blue')
  })

  it('is not settled by a person or another bot', async () => {
    ask()
    settle('Sam', 'Red', '')
    settle('Sam', 'Red', 'build')
    await open()
    expect(card()!.dataset.status).toBe('open')
  })
})
