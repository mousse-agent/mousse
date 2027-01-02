// @vitest-environment jsdom
/**
 * The details of a person or a bot beside the messages, opened from a picture, a name and a chip, on the app's own store
 * and components, with the sample service that gives each person only what is theirs.
 * Inputs: everyone's own and other people's, somebody who left, a bot seen by its owner and by others, one that is in the
 * Group no more, rights given to nobody, a person, a role and everyone, a Group without private conversations, a channel
 * only admins write in, words already in the box, a narrow window, and the panels they take the place of with something
 * changed in them. Then a bot of my own that is not in the Group yet, which the `@` list offers: added, not added after all,
 * another one added in its place, words written on meanwhile, and where I can't add one.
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
const { openReplies } = await import('../../src/renderer/stores/groupReplies')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { openBotSheet } = await import('../../src/renderer/components/groups/groupDetails')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let api: ReturnType<typeof atlas>, service: ReturnType<typeof permissions>
let profile = 0
const until = (check: () => void) => act(() => vi.waitFor(check))
const details = () => host.querySelector<HTMLElement>('.group-agent')
/** A panel, unless it waits under somebody's details. */
const panel = (selector: string) => host.querySelector<HTMLElement>(`:is(${selector}):not([hidden])`)
/** What the details say, a line for each part, and the buttons below it in brackets. */
const says = () => {
  const buttons = [...details()!.querySelectorAll<HTMLElement>('.bot-about-scroll button')].filter((b) => !b.closest('.bot-about-head'))
  return [
    ...[...details()!.querySelectorAll('h2, .bot-about-doing')].map((e) => e.textContent!),
    ...buttons.map((b) => `[${(b.querySelector('.bot-about-nav-title') ?? b).textContent}]`)
  ]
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

/** Which bots of this person the personal ones in the Group are, as the service says it. Nothing: it can't be asked. */
let personal: { botId: string; mousseBotId: string; channelId?: string }[] | undefined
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
    if (personal && method === 'groups.responders.list') return { account: 'me', models: [], bots: [], personal }
    return service.offered.includes(method as never) ? service.request(method, input) : chat.request(method, input)
  }
  const bots = fakeBots()
  installPreload(bots, { platformRequest: { request } } as never)
  setBotsClient(bots.client)
  const id = `details-${++profile}`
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
  personal = undefined
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  openReplies(undefined)
  useGroupsStore.getState().activate(null)
  setBotsClient(null)
  vi.unstubAllGlobals()
})

const escape = () => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))

it('open from a picture, a name and a chip, and say who that is', async () => {
  await start('priya')
  await press(picture(KIM))
  expect(says()).toEqual(['Kim', 'Member', '[Message]'])
  // The keyboard is in them, so a screen reader says whose they are and Tab goes to their buttons.
  expect([document.activeElement, details()!.getAttribute('aria-label')]).toEqual([details(), 'Kim’s profile'])
  await press(nameOf(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance', '[Message]']))
  // My own: nobody to write to.
  await press(nameOf(LEDGER))
  expect(says()).toEqual(['Priya', 'You · Member · Design · Finance'])
  await press(chip(PRIYA))
  await until(() => expect(says()).toEqual(['Scout', 'Sam’s bot', 'You can use it', '[Can use]']))
  await press(chip(LEDGER))
  await until(() => expect(says()).toEqual(['Ledger', 'Ana’s bot', 'You can use it', '[Can use]']))
})

it('take the place of Channel info and give it back, and go on from a person to a bot of theirs and to its owner', async () => {
  await start('priya')
  await press(named('Channel info'))
  const info = () => panel('aside[aria-label="Channel info"]')
  await until(() => expect(named('Ana', info()!)).toBeTruthy())
  await press(named('Ana', info()!))
  expect([says(), info()]).toEqual([['Ana', 'Owner', '[Message]', '[Ledger]'], null])
  await press(named('Ledger', details()!))
  await until(() => expect(says().slice(0, 2)).toEqual(['Ledger', 'Ana’s bot']))
  await press(named('Ana’s bot', details()!))
  expect(says()[0]).toBe('Ana')
  await escape()
  expect(details()).toBeNull()
  await until(() => expect(named('Sam', info()!)).toBeTruthy())
  await press(named('Sam', info()!))
  await press(named('Close Profile', details()!))
  expect([details(), !!info()]).toEqual([null, true])
})

it('lie over the replies they were opened from, which are there again after', async () => {
  await start('priya')
  const replies = () => panel('.group-replies-panel')
  const also = () => replies()!.querySelector<HTMLInputElement>('.group-also input')!
  await press(named('Reply', row(KIM)))
  await until(() => expect(replies()).toBeTruthy())
  await press(also())
  await press(replies()!.querySelector<HTMLElement>('.group-row-side button'))
  expect([says()[0], replies()]).toEqual(['Kim', null])
  // Escape is for what can be seen.
  await escape()
  expect([details(), also().checked]).toEqual([null, true])
  // The line under the message opens them again from there, and only then closes them.
  await press(picture(LEO))
  await press(named('Reply', row(KIM)))
  expect([details(), !!replies()]).toEqual([null, true])
  // Other replies than those that are open take the place of the details.
  await press(picture(LEO))
  await press(named('Reply', row(LEO)))
  await until(() => expect([details(), replies()!.textContent!.includes(LEO)]).toEqual([null, true]))
  // Nobody sees them under details, so they are read anew only when they show again.
  await press(picture(KIM))
  const { chat } = useGroupsStore.getState(), reads = vi.spyOn(chat!.history, 'open')
  const ofReplies = () => reads.mock.calls.filter(([, list]) => list).length
  vi.spyOn(chat!.history, 'live').mockReturnValue(false)
  await act(async () => chat!.store.setState((s) => ({ revision: s.revision + 1 })))
  expect(ofReplies()).toBe(0)
  await escape()
  await until(() => expect(ofReplies()).toBe(1))
})

it('keep what was being changed under them', async () => {
  await start('ana')
  await act(async () => useGroupsStore.setState({ edits: new Set(['groups.rename']) }))
  const change = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const settings = () => panel('.group-settings')
  await press(named('Group settings'))
  const name = () => settings()!.querySelector<HTMLInputElement>('[aria-label="Group name"]')!
  await change(name(), 'Atlas north')
  await press(named('People & requests', settings()!))
  await press(named('Leo', settings()!))
  expect([says()[0], settings(), !!row(KIM)]).toEqual(['Leo', null, true])
  await press(named('Close Profile', details()!))
  expect([name().value, host.querySelector('article')]).toEqual(['Atlas north', null])
})

it('lie over the channel in a narrow window, name the way back, and count nothing there as read', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(560)
  try {
    await start('priya')
    const covered = () => host.querySelector('.group-workspace')!.hasAttribute('data-covered')
    expect(covered()).toBe(false)
    const shown = vi.spyOn(useGroupsStore.getState().chat!.history, 'show')
    await press(picture(KIM))
    expect([covered(), named('Close Profile', details()!)]).toEqual([true, undefined])
    // Nor by being asked for anew, which counts as read: that waits.
    const reads = vi.spyOn(useGroupsStore.getState().chat!.history, 'open')
    const anew = () => act(async () => useGroupsStore.getState().chat!.store.setState((s) => ({ revision: s.revision + 1 })))
    await anew()
    expect([shown.mock.calls, reads.mock.calls]).toEqual([[], []])
    await press(named('Back to #design', details()!))
    expect([covered(), details()]).toEqual([false, null])
    // The messages are on screen again only now.
    expect(shown).toHaveBeenCalledTimes(1)
    await until(() => expect(reads).toHaveBeenCalled())
  } finally {
    width.mockRestore()
  }
})

it('closes the replies that lie over the box a private message is written in', async () => {
  await start('priya')
  await press(named('Reply', row(KIM)))
  await until(() => expect(panel('.group-replies-panel')).toBeTruthy())
  await press(picture(LEO))
  await until(() => expect(says()).toContain('[Message]'))
  await press(named('Message', details()!))
  await until(() => expect(document.activeElement).toBe(host.querySelector('textarea[aria-label="Ask privately"]')))
  expect(host.querySelector('.group-replies-panel')).toBeNull()
})

it('are not there for somebody who left, and close when somebody leaves or another channel opens', async () => {
  await start('priya', () => {
    api.group.members = api.group.members.filter((m) => m.memberId !== 'leo')
    api.group.bots = api.group.bots.filter((b) => b.botId !== 'ledger')
  })
  expect(row(LEO).querySelector('strong')!.textContent).toBe('Former member')
  expect([picture(LEO), nameOf(LEO), chip(LEDGER)]).toEqual([null, null, null])
  const kim = nameOf(KIM)!
  kim.focus()
  await press(kim)
  await escape()
  // The name that was pressed has the keyboard again.
  expect([details(), document.activeElement]).toEqual([null, kim])
  await press(kim)
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, members: view!.group.members.filter((m) => m.memberId !== 'kim') } } }))
  expect(details()).toBeNull()
  await press(nameOf(LEDGER))
  expect(details()).toBeTruthy()
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  expect(details()).toBeNull()
})

it('say of a bot that is in the Group no more whose it was, and close when it is taken out', async () => {
  await start('priya')
  await press(chip(PRIYA))
  await until(() => expect(says()[2]).toBe('You can use it'))
  const { view } = useGroupsStore.getState()
  const bots = view!.group.bots.map((b) => (b.botId === 'scout' ? { ...b, inactive: true as const } : b))
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, bots } } }))
  expect(details()).toBeNull()
  await press(chip(PRIYA))
  expect(says()).toEqual(['Scout', 'Sam’s bot', 'Inactive'])
  // A person's details list who can be asked now.
  await press(named('Sam’s bot', details()!))
  expect(says()).toEqual(['Sam', 'Member · Design', '[Message]'])
})

it('writes to a person behind the lock, for nobody but them', async () => {
  await start('priya')
  await press(named('Group settings'))
  await press(named('People & requests'))
  await press(named('Leo', host))
  await press(named('Message', details()!))
  expect(details()).toBeNull()
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask privately"]')
  await until(() => expect(document.activeElement).toBe(box()))
  await until(() => expect(host.textContent).toContain('Only you, Leo and Ana (Group owner)'))
  // Nothing was written yet: another person takes their place.
  await press(picture(KIM))
  await press(named('Message', details()!))
  await until(() => expect(host.textContent).toContain('Only you, Kim and Ana (Group owner)'))
  // With words for Kim in it, Kim stays, and the line names both.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), 'Friday?')
    box()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press(picture(LEO))
  await press(named('Message', details()!))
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
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance', '[Message]']))
  await press(named('Message', details()!))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('Said in just Leo'))
  // The channel's own box stays open to everyone.
  expect(host.querySelector('textarea[aria-label="Message #design"]')).toBeTruthy()
  await press(named('Channel info'))
  await until(() => expect(named('Ana', host.querySelector('aside')!)).toBeTruthy())
  await press(named('Ana', host.querySelector('aside')!))
  await press(named('Message', details()!))
  await until(() => expect(host.querySelector('aside[aria-label="Private conversation"]')?.textContent).toContain('Said in just Ana'))
})

it('keeps Message while the Group is asked again what works in it', async () => {
  await start('priya')
  await press(picture(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance', '[Message]']))
  hold = (method) => (method === 'groups.features' ? new Promise(() => {}) : undefined)
  await act(async () => permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance', '[Message]']))
  // The lock is closed at once. Nothing can be sent until it is known who would read it.
  await press(named('Message', details()!))
  expect(host.querySelector('textarea[aria-label="Ask privately"]')).toBeTruthy()
  expect(host.textContent).toContain('Can’t check who would read this right now.')
})

it('has no Message where the Group has no private conversations, or this person can’t start one here', async () => {
  await start('priya', () => {
    service.offered = service.offered.filter((m) => !m.startsWith('groups.private.'))
  })
  await press(picture(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance']))
  await act(async () => root.unmount())
  root = createRoot(host)
  await start('priya', () => {
    service.offered = service.offered.filter((m) => m !== 'groups.private.start')
  })
  await press(picture(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance']))
  await act(async () => root.unmount())
  root = createRoot(host)
  await start('priya')
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, channel: { ...view!.channel, adminsOnly: true } } }))
  await press(picture(LEO))
  await until(() => expect(says()).toEqual(['Leo', 'Member · Finance']))
})

it('name for the owner everyone who can use their bot, above its settings', async () => {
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
    await until(() => expect(says().slice(0, 3)).toEqual(['Scout', 'Your bot', words]))
    expect(says()).toContain('[Can use]')
    await act(async () => root.unmount())
    root = createRoot(host)
  }
  let read!: () => void
  const wait = new Promise<void>((resolve) => (read = resolve))
  hold = (method) => (method === 'groups.rights.read' ? wait : undefined)
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(says()[2]).toBe('Checking…'))
  await act(async () => read())
  await until(() => expect(says()[2]).toBe('Everyone can use it'))
})

it('open the own settings of a bot of mine on this computer, and say where they are for one that is not here', async () => {
  personal = [{ botId: 'scout', mousseBotId: 'mine' }]
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(says()).toContain('[Open its settings]'))
  expect(details()!.textContent).not.toContain('This is your own bot')
  await press([...details()!.querySelectorAll('button')].find((b) => b.textContent!.startsWith('Open its settings')))
  await until(() => expect([useChatsStore.getState().activeBotId, useBotsStore.getState().aboutOpen, details()]).toEqual(['mine', true, null]))
  await act(async () => root.unmount())
  root = createRoot(host)
  personal = []
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(details()!.textContent).toContain('This is your own bot'))
  expect(says()).not.toContain('[Open its settings]')
})

it('show the Tools of a personal bot of mine only in the channel it answers in, also in #general, which lists every bot', async () => {
  const again = async () => {
    await act(async () => root.unmount())
    root = createRoot(host)
  }
  const inGeneral = async () => {
    await act(() => useGroupsStore.getState().open('atlas', 'general'))
    await until(() => expect(useGroupsStore.getState().view?.channel.channelId).toBe('general'))
    await act(async () => openBotSheet({ groupId: 'atlas', botId: 'scout' }))
  }
  // It answers in #design, open here.
  personal = [{ botId: 'scout', mousseBotId: 'mine', channelId: 'design' }]
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(says()).toContain('[Tools]'))
  await press([...details()!.querySelectorAll('button')].find((b) => b.textContent!.startsWith('Tools')))
  await until(() => expect(details()!.querySelector('#bot-about-tools')).toBeTruthy())
  // #general lists it too, but it answers elsewhere: nothing of its tools is there to give.
  await inGeneral()
  await until(() => expect(says()).toContain('[Open its settings]'))
  expect(says()).not.toContain('[Tools]')
  await again()
  // It answers in #general.
  personal = [{ botId: 'scout', mousseBotId: 'mine', channelId: 'general' }]
  await start('sam')
  await inGeneral()
  await until(() => expect(says()).toContain('[Tools]'))
  await again()
  // Then not in #design, though that channel has it.
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(says()).toContain('[Open its settings]'))
  expect(says()).not.toContain('[Tools]')
  await again()
  // Not run on this computer: its tools are set where it runs.
  personal = []
  await start('sam')
  await press(chip(PRIYA))
  await until(() => expect(details()!.textContent).toContain('This is your own bot'))
  expect(says()).not.toContain('[Tools]')
})

it('say of a bot of the Group that nobody can use it, and to somebody else only that they can’t', async () => {
  const none = () => {
    const ledger = service.rights.get('ledger')!
    ledger.set = false
  }
  await start('ana', none)
  await press(chip(LEDGER))
  await until(() => expect(says()[2]).toBe('Nobody can use it yet'))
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
  await until(() => expect(says()).toEqual(['Ledger', 'Ana’s bot', 'You can’t use it yet', '[Can use]']))
})

const textbox = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
const write = async (box: HTMLTextAreaElement, letters: string) => {
  for (const data of letters)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, box.value + data)
      box.setSelectionRange(box.value.length, box.value.length)
      box.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data, bubbles: true }))
    })
}
const offered = () => [...document.querySelectorAll('[role="listbox"] .composer-suggestion-text')].map((e) => e.textContent)
const chips = () => [...host.querySelectorAll('.composer-name')].map((e) => e.lastChild!.textContent)

it('offer my own bots in the `@` list after those of the Group, and add the one picked before it is asked', async () => {
  await start('sam')
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await until(() => expect(textbox('Message #general')).toBeTruthy())
  const asked = () => service.calls.filter((c) => c.method === 'groups.personal.list').length
  await write(textbox('Message #general'), 'To me@mail.com')
  expect(asked()).toBe(0)
  await write(textbox('Message #general'), ' @')
  const NEW = 'Your bot · not in this Group yet'
  // They come a moment later and move no row: those who can be asked now stand first.
  await until(() => expect(offered().slice(-2)).toEqual(['Study notes' + NEW, 'Travel planner' + NEW]))
  expect(offered()).toContain('ScoutYour bot')
  await write(textbox('Message #general'), 'travel p')
  expect(offered()).toEqual(['Travel planner' + NEW])
  const enter = () => act(async () => void textbox('Message #general').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')
  await enter()
  // Chosen there already, and not added by the pick alone. What was typed stays as it is until it is.
  await until(() => expect(named('Add Travel planner', sheet()!)).toHaveProperty('disabled', false))
  expect(sheet()!.textContent).toContain('Finding trips and times that suit me.')
  expect(service.calls.some((c) => c.method === 'groups.personal.add')).toBe(false)
  await press(named('Close', sheet()!))
  expect([sheet(), textbox('Message #general').value, chips()]).toEqual([null, 'To me@mail.com @travel p', []])

  await write(textbox('Message #general'), ', or @travel')
  await enter()
  await until(() => expect(named('Add Travel planner', sheet()!)).toHaveProperty('disabled', false))
  hold = (method) => {
    if (method === 'groups.personal.add') {
      api.group.bots = [...api.group.bots, { botId: 'own', name: 'Travel planner', ownerMemberId: 'sam', online: true }]
      api.group.revision = String(BigInt(api.group.revision) + 1n)
    }
    return undefined
  }
  await press(named('Add Travel planner', sheet()!))
  await until(() => expect([sheet(), chips()]).toEqual([null, ['Travel planner']]))
  // It is named where it was asked for the second time, and nowhere before.
  expect(textbox('Message #general').value).toBe('To me@mail.com @travel p, or @Travel planner ')
})

it('name the bot that was added, where it was asked for, also when it is another one or I wrote on', async () => {
  await start('sam')
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  const box = () => textbox('Message #general')
  await until(() => expect(box()).toBeTruthy())
  await write(box(), 'Ask @trav')
  await until(() => expect(offered()).toHaveLength(1))
  await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')
  await until(() => expect(named('Add Travel planner', sheet()!)).toHaveProperty('disabled', false))
  await press(sheet()!.querySelector<HTMLElement>('[aria-label="Your bot"]'))
  await press([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === 'Study notes'))
  await until(() => expect(named('Add Study notes', sheet()!)).toHaveProperty('disabled', false))
  const added = api.group.bots
  await press(named('Add Study notes', sheet()!))
  await until(() => expect(sheet()).toBeNull())
  await write(box(), ' about it')
  expect([box().value, chips()]).toEqual(['Ask @trav about it', []])
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, bots: [...added, { botId: 'own', name: 'Study notes', ownerMemberId: 'sam', online: true }] }, channel: { ...view!.channel, botIds: [...view!.channel.botIds, 'own'] } } }))
  await until(() => expect([box().value, chips()]).toEqual(['Ask @Study notes about it', ['Study notes']]))
})

it('name no bot that comes late in words that are for somebody alone by then', async () => {
  await start('sam')
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await until(() => expect(named('Private')).toBeTruthy())
  await write(textbox('Message #general'), 'Ask @trav')
  await until(() => expect(offered()).toHaveLength(1))
  await act(async () => void textbox('Message #general').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  await until(() => expect(named('Add Travel planner')).toHaveProperty('disabled', false))
  const bots = api.group.bots
  await press(named('Add Travel planner'))
  await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  await press(named('Private'))
  const { view } = useGroupsStore.getState()
  await act(async () => useGroupsStore.setState({ view: { ...view!, group: { ...view!.group, bots: [...bots, { botId: 'own', name: 'Travel planner', ownerMemberId: 'sam', online: true }] }, channel: { ...view!.channel, botIds: [...view!.channel.botIds, 'own'] } } }))
  expect([textbox('Ask privately').value, chips()]).toEqual(['Ask @trav', []])
})

it('offer none of my bots where I can’t add one', async () => {
  await start('sam', () => {
    service.offered = service.offered.filter((m) => m !== 'groups.personal.add')
  })
  await write(textbox('Message #design'), '@t')
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
  expect(offered().join()).not.toContain('not in this Group')
  expect(service.calls.some((c) => c.method === 'groups.personal.list')).toBe(false)
})
