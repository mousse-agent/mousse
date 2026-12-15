// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeBots, installPreload } from './fakeBotsClient'
import { atlas } from '../fixtures/groups/atlas'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', () => ({
  MarkdownPreview: () => null
}))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({
  ComposerQuestionModal: () => null
}))
const { ChatsSidebar } = await import('../../src/renderer/components/chats/ChatsSidebar')
const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useBotsStore, setBotsClient } = await import('../../src/renderer/stores/botsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>
let profile = 0
const find = (label: string) =>
  [...host.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label
  )
const button = (label: string) => {
  const b = find(label)
  if (!b) throw new Error('Missing control ' + label)
  return b
}
const click = async (label: string) => {
  await act(async () => button(label).click())
}
const type = async (name: string, value: string) => {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function mount(enabled = true) {
  await act(async () => {
    const id = 'profile-' + ++profile
    useChatsStore.getState().activate(id)
    if (enabled) await useGroupsStore.getState().connect(id, api)
    root.render(
      createElement('div', null, createElement(ChatsSidebar), createElement(ChatWorkspace))
    )
  })
}
beforeEach(() => {
  const bots = fakeBots()
  installPreload(bots)
  setBotsClient(bots.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  api = atlas()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGroupsStore.getState().activate(null)
  useChatsStore.setState(useChatsStore.getInitialState())
  useBotsStore.setState(useBotsStore.getInitialState())
  setBotsClient(null)
})

it('keeps the legacy Groups section without a session', async () => {
  await mount(false)
  expect(find('Open a Space')).toBeTruthy()
  expect(find('Add channel')).toBeUndefined()
  expect(host.textContent).toContain('No groups')
})

it('opens a keyboard-selected channel, creates a subset and confirms scoped removal', async () => {
  const create = vi.spyOn(api, 'groups.channels.create')
  await mount()
  const expand = button('Expand Atlas')
  expand.focus()
  await act(async () => {
    expand.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  expect(
    button('Open #general').compareDocumentPosition(button('Open #design')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  await click('Add channel')
  await type('Channel name', ' Launch ')
  expect(button('Mina').disabled).toBe(true)
  await click('Jo')
  await click('Notes')
  await click('Create channel')
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: 'atlas',
      expectedRevision: '9007199254740993',
      name: 'Launch',
      memberIds: ['mina', 'jo'],
      botIds: ['notes']
    })
  )
  expect(button('Open #Launch').getAttribute('aria-current')).toBe('true')
  await click('Channel info for Launch')
  const panel = () => host.querySelector('aside')!.textContent!
  expect(panel()).toContain('Notes')
  expect(panel()).not.toContain('Build')
  await click('Manage access')
  await click('Jo')
  await click('Save changes')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Jo')
  await click('Confirm removal')
  expect(panel()).not.toContain('Jo')
  await click('Group info for Atlas')
  expect(panel()).toContain('Jo')
  expect(panel()).toContain('Offline')
})

it('can grant an offline bot access without its owner, and leaves local chats reachable', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'Ops')
  await type('Search Bots', 'bui')
  expect(find('Notes')).toBeUndefined()
  await click('Build')
  await click('Create channel')
  await click('Channel info for Ops')
  const panel = host.querySelector('aside')!
  expect(panel.textContent).toContain('Build')
  expect(panel.textContent).not.toContain('Jo')
  const local = {
    id: 'local',
    kind: 'direct' as const,
    name: 'Local chat',
    threadId: 't',
    participants: [],
    createdAt: '',
    updatedAt: '',
    messages: []
  }
  Object.assign(window.mousse, {
    platformRequest: {
      request: async (method: string) => {
        if (method !== 'chats.get') throw new Error('Unexpected chat method')
        return local
      }
    }
  })
  await act(async () => {
    useChatsStore.setState({ snapshot: { agents: [], devices: [], chats: [local] } })
  })
  const row = [...host.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Local chat')
  )!
  await act(async () => row.click())
  expect(host.querySelector('main h1')?.textContent).toContain('Local chat')
  expect(host.querySelector('aside')).toBeNull()
  expect(button('Open #Ops').hasAttribute('aria-current')).toBe(false)
})

it('keeps a direct chat chosen during a disconnect when Groups reconnect', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Open #design')
  api.online = () => false
  vi.spyOn(api, 'groups.list').mockRejectedValueOnce(new Error('offline'))
  await act(async () => api.changed())
  expect(host.textContent).not.toContain('#design')

  Object.assign(window.mousse, {
    platformRequest: {
      request: async () => ({
        id: 'direct',
        name: 'Local chat',
        kind: 'direct',
        participants: [],
        messages: []
      })
    }
  })
  await act(async () => useChatsStore.getState().openChat('direct'))
  api.online = () => true
  await act(async () => api.changed())
  expect(button('Open #design').hasAttribute('aria-current')).toBe(false)
  expect(host.querySelector('main h1')?.textContent).toContain('Local chat')
})

it('separates Group policy, channel posting and private mute, and protects general', async () => {
  const mute = vi.spyOn(api, 'groups.channels.mute')
  await mount()
  await click('Group info for Atlas')
  await click('Members can add channels')
  await click('Members can invite people')
  expect(api.group.membersCanAddChannels).toBe(false)
  expect(api.group.membersCanInvite).toBe(true)
  await click('Channel info for general')
  expect(find('Manage access')).toBeUndefined()
  expect(host.querySelector('aside')?.textContent).toContain('Build')
  await click('Mute notifications')
  expect(mute).toHaveBeenCalledWith({
    groupId: 'atlas',
    channelId: 'general',
    muted: true,
    opId: expect.any(String)
  })
  await click('Only admins can post')
  expect(button('Only admins can post').getAttribute('aria-checked')).toBe('true')
  await click('Channel info for design')
  expect(button('Mute notifications').getAttribute('aria-checked')).toBe('false')
})

it('withholds other people’s controls from a member and blocks offline edits', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  api.group.membersCanAddChannels = false
  api.online = () => false
  await mount()
  await click('Group info for Atlas')
  expect(find('Add channel')).toBeUndefined()
  expect(button('Members can invite people').disabled).toBe(true)
  await click('Channel info for design')
  expect(find('Manage access')).toBeUndefined()
  expect(button('Only admins can post').disabled).toBe(true)
  expect(button('Mute notifications').disabled).toBe(true)
})

it('lets a member disable only their own bot without exposing Group edits', async () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[1].role = 'owner'
  const remove = vi.spyOn(api, 'groups.bots')
  await mount()
  await click('Group info for Atlas')
  await click('Manage your bots')
  expect(host.querySelector('input[aria-label="Group name"]')).toBeNull()
  expect(button('Build').disabled).toBe(true)
  await click('Notes')
  expect(remove).not.toHaveBeenCalled()
  await click('Remove from Group')
  expect(remove).toHaveBeenCalledWith(
    expect.objectContaining({ groupId: 'atlas', botId: 'notes', action: 'bot.remove' })
  )
  expect(find('Manage your bots')).toBeUndefined()
  expect(host.querySelector('aside')?.textContent).toContain('Build')
})

it('keeps a rejected name editable and drops a stale roster before another save', async () => {
  await mount()
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'design')
  await click('Create channel')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Channel name"]')!.value).toBe(
    'design'
  )
  await type('Channel name', 'Planning')
  api.group.revision = '9007199254740994'
  api.group.members.pop()
  await click('Create channel')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(find('Open #Planning')).toBeUndefined()
  await click('Add channel')
  expect(find('Sam')).toBeUndefined()
})

it('requires a Group confirmation before removing a member and their bots', async () => {
  const moderate = vi.spyOn(api, 'groups.moderate')
  await mount()
  await click('Group info for Atlas')
  await click('Manage Group')
  expect(button('Mina').disabled).toBe(true)
  await click('Jo')
  expect(moderate).not.toHaveBeenCalled()
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Build')
  await click('Remove from Group')
  expect(moderate).toHaveBeenCalledWith(
    expect.objectContaining({
      groupId: 'atlas',
      action: 'member.remove',
      memberId: 'jo',
      expectedRevision: '9007199254740993'
    })
  )
  expect(host.querySelector('aside')?.textContent).not.toContain('Jo')
  expect(host.querySelector('aside')?.textContent).not.toContain('Build')
  await click('Channel info for design')
  expect(host.querySelector('aside')?.textContent).toContain('Notes')
})

it('discards a late create after switching profiles', async () => {
  let finish!: () => void
  api['groups.channels.create'] = () =>
    new Promise((resolve) => {
      finish = () => resolve({ channelId: 'design', revision: '42' })
    })
  await mount()
  await click('Expand Atlas')
  await click('Add channel')
  await type('Channel name', 'Planning')
  await click('Create channel')
  expect(button('Create channel').disabled).toBe(true)
  await act(async () => {
    useChatsStore.getState().activate('other')
    finish()
  })
  expect(host.textContent).not.toContain('Atlas')
  expect(host.querySelector('[role="dialog"]')).toBeNull()
})
