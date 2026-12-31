// @vitest-environment jsdom
/** What a window still shows of the bots that answered in a Group: what they wrote, and the notes they kept, to delete. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupBotNotes } from '../../src/renderer/components/groups/GroupBotNotes'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'
import { createStore } from 'zustand/vanilla'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// ChatComposer sizes its textarea with a ResizeObserver, which jsdom does not have.
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
const groupId = 'a'.repeat(32)
const otherGroupId = '1'.repeat(32)
const me = 'e'.repeat(32)
const jo = 'f'.repeat(32)
const botId = 'b'.repeat(32)

let host: HTMLElement
let root: Root
const before = (window as { mousse?: unknown }).mousse
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  useBotsStore.setState({ bots: [{ id: 'mousse-bot-1', name: 'Helper', look: { colour: 'teal', accessory: 'glasses', kind: 'mousse' } }] as never })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  useBotsStore.setState({ bots: [] })
  ;(window as { mousse?: unknown }).mousse = before
})

/** The service: the notes of each Group, for the account signed in. */
function service(kept: Record<string, [string, number | null][]>) {
  const state = { account: 'mine', fails: undefined as string | undefined }
  const request = vi.fn(async (method: string, input: { groupId: string; mousseBotId?: string; account?: string }): Promise<unknown> => {
    if (state.fails) throw Object.assign(new Error('refused'), { code: state.fails })
    const bots = (kept[input.groupId] ?? []).map(([mousseBotId, notes]) => ({ mousseBotId, notes }))
    if (method === 'groups.bots.notes') return { account: state.account, bots }
    if (method !== 'groups.bots.notes.clear') throw new Error('unexpected ' + method)
    if (input.account !== state.account) throw Object.assign(new Error('refused'), { code: 'stale_revision' })
    kept[input.groupId] = kept[input.groupId]!.filter(([bot]) => bot !== input.mousseBotId)
    return {}
  })
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request } }
  return { state, request, cleared: () => request.mock.calls.filter(([method]) => method === 'groups.bots.notes.clear').map(([, input]) => input) }
}
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name)
const click = (name: string) => act(async () => button(name)!.click())
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
async function mount(id = groupId) {
  await act(async () => root.render(createElement(GroupBotNotes, { groupId: id })))
  await flush()
}

it('deletes what a bot noted in this Group after a second click, and shows nothing once there is nothing', async () => {
  const s = service({ [groupId]: [['mousse-bot-1', 2]], [otherGroupId]: [['mousse-bot-1', 1]] })
  await mount()
  expect(host.textContent).toContain('Helper')
  expect(host.textContent).toContain('2 notes, encrypted on this computer')
  await click('Delete the notes Helper kept')
  expect(host.textContent).toContain('This can’t be undone.')
  await click('Keep')
  expect(s.cleared()).toEqual([])
  await click('Delete the notes Helper kept')
  await click('Delete 2 notes')
  await flush()
  expect(s.cleared()).toEqual([{ groupId, mousseBotId: 'mousse-bot-1', account: 'mine' }])
  expect(host.textContent).toBe('')
  await mount(otherGroupId)
  expect(host.textContent).toContain('1 note, encrypted')
})

it('lets notes that can’t be read be deleted, and those of a bot it does not know yet', async () => {
  const s = service({ [groupId]: [['mousse-bot-1', null], ['later', 3]] })
  await mount()
  expect(host.textContent).toContain('Can’t be read right now. They are kept unless you delete them.')
  await click('Delete the notes Helper kept')
  await click('Delete notes')
  await flush()
  await click('Delete the notes Your bot kept')
  await click('Delete 3 notes')
  await flush()
  expect(s.cleared().map((input) => input.mousseBotId)).toEqual(['mousse-bot-1', 'later'])
})

it('deletes only the notes of the account it showed them for, and says so when that changed', async () => {
  const s = service({ [groupId]: [['mousse-bot-1', 2]] })
  await mount()
  await click('Delete the notes Helper kept')
  s.state.account = 'other'
  await click('Delete 2 notes')
  await flush()
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('someone else now, so nothing was deleted')
  expect(host.textContent).toContain('2 notes')
  expect(button('Delete 2 notes')).toBeUndefined()
})

it('says when notes could not be read or deleted, and never while another Group shows', async () => {
  const s = service({ [groupId]: [['mousse-bot-1', 2]] })
  await mount()
  await click('Delete the notes Helper kept')
  s.state.fails = 'unavailable'
  await click('Delete 2 notes')
  expect(host.querySelector('[role="alert"]')!.textContent).toBe('Couldn’t delete the notes. Try again.')
  expect(button('Delete 2 notes')).toBeTruthy()
  await mount(otherGroupId)
  expect(host.querySelector('[role="alert"]')!.textContent).toBe('Couldn’t read what your bots noted here.')
  expect(host.textContent).not.toContain('Helper')
  s.state.fails = undefined
  await mount()
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('shows the bot face and name for bot replies and mention chips from message history', async () => {
  const otherBot = 'd'.repeat(32)
  const localView = {
    group: {
      groupId,
      name: 'Atlas',
      revision: '4',
      myMemberId: me,
      role: 'member',
      members: [
        { memberId: me, name: 'Mina', role: 'member' },
        { memberId: jo, name: 'Jo', role: 'member' }
      ],
      bots: [
        { botId, name: 'Helper', ownerMemberId: jo, online: true, look: 'v1|teal|glasses|mousse|round|white' },
        { botId: otherBot, name: 'Plain', ownerMemberId: jo, online: false }
      ],
      channels: []
    },
    channel: { channelId: 'c'.repeat(32), name: 'general', adminsOnly: false }
  }
  const chatStore = createStore(() => ({
    drafts: new Map<string, string>(),
    notKept: new Map(),
    liveMentions: new Map(),
    // The messages the chat read, by channel.
    history: new Map([
      [
        'k',
        {
          head: '2',
          messages: [
            { messageId: '1'.repeat(32), sequence: '1', memberId: jo, text: 'ping', mentions: [botId, otherBot] },
            { messageId: '2'.repeat(32), sequence: '2', memberId: jo, botId, text: 'on it' }
          ]
        }
      ]
    ]),
    revision: 0,
    live: 'off' as const
  }))
  const chat = {
    store: chatStore,
    key: () => 'k',
    invalidate: vi.fn(),
    open: vi.fn(async () => {}),
    place: () => undefined,
    sent: () => undefined,
    keepPlace: vi.fn(),
    forgetDrafts: vi.fn(),
    edit: vi.fn(),
    send: vi.fn(),
    earlier: { store: createStore(() => ({ channels: new Map() })), more: () => false },
    files: { store: createStore(() => ({ boxes: new Map(), offered: new Map() })), ask: vi.fn(async () => {}), shown: () => undefined },
    reactions: { store: createStore(() => ({ channels: new Map() })), show: vi.fn(), hide: vi.fn(), refresh: vi.fn() },
    outbox: { store: createStore(() => ({ channels: new Map(), written: new Map() })), settle: vi.fn(), admit: vi.fn() }
  }
  await act(async () => {
    root.render(createElement(GroupConversation, { chat: chat as never, view: localView as never }))
  })
  await flush()
  const articles = [...host.querySelectorAll('article.chat-participant-message')]
  expect(articles).toHaveLength(2)
  // First message: human sender with ChatAvatar, two mention entries, each with the bot's face.
  expect(articles[0]!.querySelector('strong')?.textContent).toBe('Jo')
  expect(articles[0]!.querySelector('.chat-avatar')?.textContent).toBe('J')
  const mentionChip = articles[0]!.querySelector('.bot-tag.is-group')
  expect(mentionChip?.querySelector('.bot-tag-name')?.textContent).toBe('Helper')
  expect(mentionChip?.querySelector('.bot-face')?.getAttribute('data-colour')).toBe('teal')
  expect([...articles[0]!.querySelectorAll('.bot-tag')].map((chip) => [chip.querySelector('.bot-tag-name')!.textContent, !!chip.querySelector('.bot-face')])).toEqual([['Helper', true], ['Plain', true]])
  // Second message: bot reply shows bot name and BotFace instead of owner Jo's ChatAvatar.
  expect(articles[1]!.querySelector('strong')?.textContent).toBe('Helper')
  expect(articles[1]!.querySelector('.chat-avatar')).toBeNull()
  expect(articles[1]!.querySelector('.bot-face')?.getAttribute('data-colour')).toBe('teal')
  expect(articles[1]!.querySelector('.bot-face')?.getAttribute('data-kind')).toBe('mousse')
})

it('shows bot bubble actions and run metadata only for bot messages with run details, hides reactions, and quotes replies into the composer', async () => {
  const localView = {
    group: {
      groupId,
      name: 'Atlas',
      revision: '3',
      myMemberId: me,
      role: 'member',
      members: [
        { memberId: me, name: 'Mina', role: 'member' },
        { memberId: jo, name: 'Jo', role: 'member' }
      ],
      bots: [
        { botId, name: 'Helper', ownerMemberId: jo, online: true, look: 'v1|teal|glasses|mousse|round|white' }
      ],
      channels: []
    },
    channel: { channelId: 'c'.repeat(32), name: 'general', adminsOnly: false }
  }
  const chatStore = createStore(() => ({
    drafts: new Map<string, string>(),
    notKept: new Map(),
    liveMentions: new Map(),
    // The messages the chat read, by channel.
    history: new Map([
      [
        'k',
        {
          head: '4',
          messages: [
            {
              messageId: '1'.repeat(32),
              sequence: '1',
              memberId: jo,
              text: 'Person message',
              botRun: { workedMs: 60000, chips: [{ icon: 'read', text: 'Should stay hidden' }] }
            },
            {
              messageId: '2'.repeat(32),
              sequence: '2',
              memberId: jo,
              botId,
              text: 'Bot reply with metadata',
              at: '2026-12-20T18:42:00.000Z',
              botRun: { workedMs: 72000, chips: [{ icon: 'read', text: 'Read logs' }] }
            },
            {
              messageId: '3'.repeat(32),
              sequence: '3',
              memberId: jo,
              botId,
              text: 'Plain bot reply'
            },
            {
              messageId: '4'.repeat(32),
              sequence: '4',
              memberId: me,
              text: 'My own message'
            }
          ]
        }
      ]
    ]),
    revision: 0,
    live: 'off' as const
  }))
  const reply = vi.fn()
  const edit = vi.fn((_view: unknown, text: string) => {
    chatStore.setState({ drafts: new Map([['k', text]]) })
  })
  const chat = {
    store: chatStore,
    key: () => 'k',
    invalidate: vi.fn(),
    open: vi.fn(async () => {}),
    place: () => undefined,
    sent: () => undefined,
    keepPlace: vi.fn(),
    forgetDrafts: vi.fn(),
    edit,
    reply,
    send: vi.fn(),
    earlier: { store: createStore(() => ({ channels: new Map() })), more: () => false },
    files: { store: createStore(() => ({ boxes: new Map(), offered: new Map() })), ask: vi.fn(async () => {}), shown: () => undefined },
    reactions: { store: createStore(() => ({ channels: new Map() })), show: vi.fn(), hide: vi.fn(), refresh: vi.fn() },
    outbox: { store: createStore(() => ({ channels: new Map(), written: new Map() })), settle: vi.fn(), admit: vi.fn() }
  }
  await act(async () => {
    root.render(createElement(GroupConversation, { chat: chat as never, view: localView as never }))
  })
  await flush()
  const articles = [...host.querySelectorAll('article.chat-participant-message')]
  expect(articles).toHaveLength(4)

  const [personRow, botWithMetaRow, botPlainRow, ownRow] = articles

  // Reactions are hidden everywhere while Spaces has no reaction support.
  expect(host.querySelectorAll('.bot-react-bar')).toHaveLength(0)

  // Incoming person message: Read aloud + Copy + Reply, NO run metadata even if attached.
  expect(personRow!.querySelector('button[aria-label="Read aloud"]')).not.toBeNull()
  expect(personRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(personRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(personRow!.querySelector('.bot-worked')).toBeNull()

  // Bot message with run metadata: Read aloud + Copy + Reply, time, and expandable Worked toggle.
  expect(botWithMetaRow!.querySelector('button[aria-label="Read aloud"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('.bot-bubble-time')).not.toBeNull()
  const worked = botWithMetaRow!.querySelector<HTMLButtonElement>('.bot-worked')
  expect(worked?.textContent).toContain('Worked for')
  expect(botWithMetaRow!.querySelector('.bot-steps')).toBeNull()
  await act(async () => {
    worked!.click()
  })
  expect(botWithMetaRow!.querySelector('.bot-steps')?.textContent).toContain('Read logs')

  // Consecutive bot message without metadata: in the run of the one above, which carries the face and the name; no Worked toggle.
  expect(botPlainRow!.classList.contains('is-group-start')).toBe(false)
  expect(botPlainRow!.querySelector('.bot-worked')).toBeNull()
  expect(botPlainRow!.querySelector('.bot-bubble-time')).toBeNull()
  expect(botWithMetaRow!.querySelector('.bot-face')).not.toBeNull()
  expect(botWithMetaRow!.querySelector('.group-row-by')?.textContent).toMatch(/^HelperBot/)
  expect(botPlainRow!.querySelector('.bot-face, .group-row-by')).toBeNull()

  // Own message: a row like the others, as "You", with Copy + Reply, no Read aloud, no Worked toggle.
  expect(ownRow!.querySelector('strong')?.textContent).toBe('You')
  expect(ownRow!.querySelector('.chat-avatar')?.textContent).toBe('M')
  expect(ownRow!.querySelector('button[aria-label="Copy"]')).not.toBeNull()
  expect(ownRow!.querySelector('button[aria-label="Reply"]')).not.toBeNull()
  expect(ownRow!.querySelector('button[aria-label="Read aloud"]')).toBeNull()
  expect(ownRow!.querySelector('.bot-worked')).toBeNull()

  // Reply names the message it answers, and leaves the words in the box alone.
  await act(async () => {
    botWithMetaRow!.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click()
  })
  expect(reply).toHaveBeenCalledWith(localView, { messageId: '2'.repeat(32), sender: 'Helper', text: 'Bot reply with metadata' })
  expect(edit).not.toHaveBeenCalled()

  // Uses the shared bot chat composer: Emoji, Dictation, and Send shown; Attach and Voice chat hidden.
  expect(host.querySelector('.group-input-area .composer .composer-footer')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Emoji"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Dictate"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Send message"]')).not.toBeNull()
  expect(host.querySelector('button[aria-label="Attach files"]')).toBeNull()
  expect(host.querySelector('input[type="file"]')).toBeNull()
  expect(host.querySelector('button[aria-label="Voice chat"]')).toBeNull()
})
