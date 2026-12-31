// @vitest-environment jsdom
/**
 * The card of a person or a bot: opened from a picture, a name and a chip, on the app's own store and components, with the
 * sample service that gives each person only what is theirs.
 * Inputs: everyone's own card and other people's, somebody who left, a bot seen by its owner and by others, rights given
 * to nobody, a person, a role and everyone, a Group without private conversations, a channel only admins write in, and
 * words already in the box.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RightHolder } from '../../src/shared/groupPermissions'
import { atlas } from '../fixtures/groups/atlas'
import { atlasChat } from '../fixtures/groups/chat'
import { permissionLog, permissions, type Person } from '../fixtures/groups/permissions'
import { fakeBots, installPreload } from './fakeBotsClient'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useProfileGroups } = await import('../../src/renderer/stores/profileGroups')
const { permissionsChanged } = await import('../../src/renderer/stores/groupPermissions')
const { setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let api: ReturnType<typeof atlas>, service: ReturnType<typeof permissions>
let profile = 0
/** Told what the card watches: whether the thing that was pressed can be seen. */
let seen: Map<Element, (visible: boolean) => void>
class Watching {
  constructor(private tell: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(element: Element) {
    seen.set(element, (isIntersecting) => this.tell([{ isIntersecting }]))
  }
  disconnect() {}
}

const until = (check: () => void) => act(() => vi.waitFor(check))
const card = () => document.body.querySelector<HTMLElement>('.group-card')
/** What the card says, a line for each part, and its buttons in brackets. */
const says = () => {
  const parts = [...card()!.querySelectorAll<HTMLElement>('h2, header span:not(.chat-avatar), p, button')].filter((e) => !e.closest('.bot-face'))
  return parts.map((e) => (e.tagName === 'BUTTON' ? `[${(e.querySelector('.bot-tag-name') ?? e).textContent}]` : e.textContent!))
}
const buttons = (inside: ParentNode = document.body) => [...inside.querySelectorAll<HTMLButtonElement>('button')]
const named = (name: string, inside?: ParentNode) => buttons(inside).find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)
const press = async (button: HTMLElement | null | undefined) => {
  if (!button) throw new Error('Nothing to press')
  await act(async () => button.click())
}
const row = (text: string) => [...host.querySelectorAll<HTMLElement>('article')].find((r) => r.textContent!.includes(text))!
const picture = (text: string) => row(text).querySelector<HTMLElement>('.group-row-side button')
const nameOf = (text: string) => row(text).querySelector<HTMLElement>('strong button')
const chip = (text: string) => row(text).querySelector<HTMLElement>('.bot-tag')
const KIM = 'I can take the notes on Friday.', LEO = 'The supplier call is moved', PRIYA = 'are you around on Thursday', LEDGER = 'what does the new supplier charge'

/** What the service is asked waits for this first. */
let hold: (method: string) => Promise<void> | undefined
async function start(as: Person, prepare?: () => void) {
  api = atlas()
  const chat = atlasChat(api, { messages: permissionLog(Date.now()) })
  service = permissions(api, as)
  prepare?.()
  const request = async (method: string, input: never) => {
    if (method === 'groups.capabilities') return { capabilities: ['groups.list', ...service.offered] }
    await hold(method)
    return service.offered.includes(method as never) ? service.request(method, input) : chat.request(method, input)
  }
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request } } as never)
  setBotsClient(bots.client)
  const id = `card-${++profile}`
  function Window() {
    useProfileGroups(id, true)
    return createElement(ChatWorkspace)
  }
  await act(async () => {
    useChatsStore.getState().activate(id)
    root.render(createElement(Window))
  })
  await until(() => expect(useGroupsStore.getState().groups.length).toBeGreaterThan(0))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(host.textContent).toContain(KIM))
  if (service.offered.includes('groups.private.start')) await until(() => expect(named('Private')).toBeTruthy())
}
beforeEach(() => {
  hold = () => undefined
  seen = new Map()
  vi.stubGlobal('IntersectionObserver', Watching)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
  vi.unstubAllGlobals()
})

it('opens from a picture, a name and a chip, and says who that is', async () => {
  await start('priya')
  await press(picture(KIM))
  expect(says()).toEqual(['Kim', 'Member', '[Message]'])
  await press(nameOf(LEO))
  expect(says()).toEqual(['Leo', 'Member', '[Message]'])
  // My own: nobody to write to.
  await press(nameOf(LEDGER))
  expect(says()).toEqual(['Priya', 'Member'])
  await press(chip(PRIYA))
  await until(() => expect(says()).toEqual(['Scout', 'Sam’s bot', 'You can use it']))
  await press(chip(LEDGER))
  await until(() => expect(says()).toEqual(['Ledger', 'Ana’s bot', 'You can use it']))
})

it('opens from the lists of people and bots, and goes on from a person to a bot of theirs in the same place', async () => {
  await start('priya')
  await press(named('Channel info'))
  const panel = () => host.querySelector('aside')!
  await until(() => expect(named('Sam', panel())).toBeTruthy())
  await press(named('Ana', panel()))
  expect(says()).toEqual(['Ana', 'Owner', '[Ledger]', '[Message]'])
  const sam = named('Sam', panel())!
  await press(sam)
  expect(says()).toEqual(['Sam', 'Member', '[Scout]', '[Message]'])
  await press(card()!.querySelector<HTMLElement>('.bot-tag'))
  await until(() => expect(says()[0]).toBe('Scout'))
  // Still beside Sam, whose name gets the keyboard back.
  await act(async () => card()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(card()).toBeNull()
  expect(document.activeElement).toBe(sam)
  // Escape was for the card, not for the panel it was opened from.
  expect(panel()).toBeTruthy()
  await press([...panel().querySelectorAll<HTMLElement>('.group-responders .group-who:not(.is-face)')].find((b) => b.textContent === 'Ledger'))
  expect(says()[0]).toBe('Ledger')
})

it('has no card for somebody who left, and closes the one of somebody who leaves', async () => {
  await start('priya', () => {
    api.group.members = api.group.members.filter((m) => m.memberId !== 'leo')
    api.group.bots = api.group.bots.filter((b) => b.botId !== 'ledger')
  })
  expect(row(LEO).querySelector('strong')!.textContent).toBe('Former member')
  expect([picture(LEO), nameOf(LEO), chip(LEDGER)]).toEqual([null, null, null])
  await press(picture(KIM))
  expect(card()).toBeTruthy()
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, members: view!.group.members.filter((m) => m.memberId !== 'kim') } } }))
  expect(card()).toBeNull()
})

it('is closed by a second press, by another channel, and when what was pressed was scrolled away or is gone', async () => {
  await start('priya')
  const kim = picture(KIM)!
  await press(kim)
  // The keyboard is in it, so a screen reader says whose it is and Tab goes to its buttons.
  expect(card()!.contains(document.activeElement)).toBe(true)
  expect([card()!.getAttribute('role'), card()!.getAttribute('aria-label')]).toEqual(['dialog', 'Kim'])
  await press(kim)
  expect(card()).toBeNull()
  const list = kim.closest('.group-transcript')!
  let shown = true
  kim.checkVisibility = () => shown
  await press(kim)
  // The page around it grew and pushed it out of sight: nobody asked for the card to go.
  await act(async () => seen.get(kim)!(false))
  expect(card()).toBeTruthy()
  await act(async () => {
    list.dispatchEvent(new Event('scroll'))
    seen.get(kim)!(true)
  })
  expect(card()).toBeTruthy()
  await act(async () => seen.get(kim)!(false))
  expect(card()).toBeNull()
  await press(kim)
  shown = false
  await act(async () => seen.get(kim)!(false))
  expect(card()).toBeNull()
  await press(kim)
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  expect(card()).toBeNull()
})

it('writes to a person behind the lock, for nobody but them', async () => {
  await start('priya')
  await press(named('Group settings'))
  await press(named('People & requests'))
  await press(named('Leo', host))
  await press(named('Message', card()!))
  expect(card()).toBeNull()
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask privately"]')
  await until(() => expect(document.activeElement).toBe(box()))
  await until(() => expect(host.textContent).toContain('Only you, Leo and Ana (Group owner)'))
  // Nothing was written yet: another person takes their place.
  await press(picture(KIM))
  await press(named('Message', card()!))
  await until(() => expect(host.textContent).toContain('Only you, Kim and Ana (Group owner)'))
  // With words for Kim in it, Kim stays, and the line names both.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), 'Friday?')
    box()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press(picture(LEO))
  await press(named('Message', card()!))
  await until(() => expect(host.textContent).toContain('Only you, Kim, Leo and Ana (Group owner)'))
  expect(box()!.value).toBe('Friday?')
})

it('goes to the private conversation that is there with that person alone, and waits until it is known whether there is one', async () => {
  let known!: () => void
  const wait = new Promise<void>((resolve) => (known = resolve))
  hold = (method) => (method === 'groups.private.list' ? wait : undefined)
  await start('priya', () => {
    const talk = (id: string, members: string[], botIds: string[], under?: string) => {
      const { conversation } = service.held.get('p-prices')!
      const readers = [...new Set([...members, 'ana'])].map((memberId) => ({
        memberId, name: memberId, why: memberId === 'priya' ? 'you' as const : members.includes(memberId) ? 'chosen' as const : 'group_owner' as const
      }))
      service.held.set(id, {
        members: ['priya'],
        messages: [{ messageId: id + '-1', sequence: '1', memberId: 'priya', text: 'Said in ' + id, at: new Date().toISOString() }],
        conversation: { ...conversation, conversationId: id, under, head: '1', count: 1, audience: { ...conversation.audience, readers, bots: botIds.map((botId) => ({ botId, name: botId })) } }
      })
    }
    talk('with a bot', ['priya', 'leo'], ['ledger'])
    talk('with Kim too', ['priya', 'leo', 'kim'], [])
    talk('under a message', ['priya', 'leo'], [], 'm1')
    // Ana owns the Group and reads all of them: she is never "chosen", also not in the one with her alone.
    talk('just Ana', ['priya'], [])
    talk('just Leo', ['priya', 'leo'], [])
  })
  await press(picture(LEO))
  expect(says()).toEqual(['Leo', 'Member'])
  await act(async () => known())
  await until(() => expect(says()).toEqual(['Leo', 'Member', '[Message]']))
  await press(named('Message', card()!))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('Said in just Leo'))
  // The channel's own box stays open to everyone.
  expect(host.querySelector('textarea[aria-label="Message #design"]')).toBeTruthy()
  await press(named('Channel info'))
  await until(() => expect(named('Ana', host.querySelector('aside')!)).toBeTruthy())
  await press(named('Ana', host.querySelector('aside')!))
  await press(named('Message', card()!))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('Said in just Ana'))
})

it('keeps Message while the Group is asked again what works in it', async () => {
  await start('priya')
  await press(picture(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member', '[Message]']))
  hold = (method) => (method === 'groups.features' ? new Promise(() => {}) : undefined)
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(says()).toEqual(['Leo', 'Member', '[Message]']))
  // The lock is closed at once. Nothing can be sent until it is known who would read it.
  await press(named('Message', card()!))
  expect(host.querySelector('textarea[aria-label="Ask privately"]')).toBeTruthy()
  expect(host.textContent).toContain('Can’t check who would read this right now.')
})

it('has no Message where the Group has no private conversations, or this person can’t start one here', async () => {
  await start('priya', () => {
    service.offered = service.offered.filter((m) => !m.startsWith('groups.private.'))
  })
  await press(picture(LEO))
  expect(says()).toEqual(['Leo', 'Member'])
  await act(async () => root.unmount())
  root = createRoot(host)
  await start('priya', () => {
    service.offered = service.offered.filter((m) => m !== 'groups.private.start')
  })
  await press(picture(LEO))
  expect(says()).toEqual(['Leo', 'Member'])
  await act(async () => root.unmount())
  root = createRoot(host)
  await start('priya')
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, channel: { ...view!.channel, adminsOnly: true } } }))
  await press(picture(LEO))
  expect(says()).toEqual(['Leo', 'Member'])
})

it('names for the owner everyone who can use their bot, and opens its settings', async () => {
  const uses: [RightHolder[], string][] = [
    [[], 'Only you can use it'],
    [[{ kind: 'person', memberId: 'leo' }], 'You and Leo can use it'],
    [[{ kind: 'role', roleId: 'design' }, { kind: 'person', memberId: 'leo' }, { kind: 'person', memberId: 'left' }], 'You, Design and Leo can use it'],
    [['kim', 'leo', 'priya', 'ana'].map((memberId) => ({ kind: 'person', memberId })), 'You, Kim, Leo and 2 more can use it'],
    [[{ kind: 'person', memberId: 'leo' }, { kind: 'everyone' }], 'Everyone can use it']
  ]
  for (const [to, words] of uses) {
    await start('sam', () => {
      for (const ability of service.rights.get('scout')!.abilities) ability.to = ability.kind === 'answer' ? to : []
    })
    await press(chip(PRIYA))
    await until(() => expect(says()).toEqual(['Scout', 'Your bot', words, '[Agent settings]']))
    await act(async () => root.unmount())
    root = createRoot(host)
  }
  let read!: () => void
  const wait = new Promise<void>((resolve) => (read = resolve))
  hold = (method) => (method === 'groups.rights.read' ? wait : undefined)
  await start('sam')
  await press(chip(PRIYA))
  expect(says()).toEqual(['Scout', 'Your bot', 'Checking…', '[Agent settings]'])
  await act(async () => read())
  await press(named('Agent settings', card()!))
  expect(card()).toBeNull()
  await until(() => expect(host.querySelector('aside[aria-label="Scout’s Agent settings"]')).toBeTruthy())
})

it('says of a bot of the Group that nobody can use it, and to somebody else only that they can’t', async () => {
  const none = () => {
    const ledger = service.rights.get('ledger')!
    ledger.set = false
  }
  await start('ana', none)
  await press(chip(LEDGER))
  await until(() => expect(says()).toEqual(['Ledger', 'Your bot', 'Nobody can use it yet', '[Agent settings]']))
  await act(async () => root.unmount())
  root = createRoot(host)
  // An ability that is stopped until its owner looks at it gives nobody anything: Finance has no other.
  await start('ana', () => {
    service.rights.get('ledger')!.abilities[0].to = [{ kind: 'person', memberId: 'leo' }]
  })
  await press(chip(LEDGER))
  await until(() => expect(says()[2]).toBe('Leo can use it'))
  await act(async () => root.unmount())
  root = createRoot(host)
  await start('leo', none)
  await press(chip(LEDGER))
  await until(() => expect(says()).toEqual(['Ledger', 'Ana’s bot', 'You can’t use it yet']))
})
