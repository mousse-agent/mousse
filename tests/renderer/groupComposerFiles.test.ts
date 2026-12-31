// @vitest-environment jsdom
/**
 * Mounted GroupChatComposer with file attachments.
 * Silent faults: inline chips left behind after notice removal (expanding to the removed file's name on send),
 * lost mention offsets when a chip before a mention goes, unrevoked preview URLs, and sends allowed before files settle.
 */
import { act, createElement, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { createGroupFiles } from '../../src/renderer/stores/groupFiles'
import { useComposerFiles } from '../../src/renderer/components/groups/GroupMessageFiles'
import {
  channelBots,
  draftReply,
  draftText,
  editDraft,
  draftNames,
  sentText,
  type GroupDraft,
  type GroupEdit
} from '../../src/renderer/components/groups/groupMentions'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'
import type { ComposerPrivacy } from '../../src/renderer/components/groups/GroupConversation'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const toasts = vi.hoisted(() => [] as string[])
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...(await original<object>()),
  showToast: ({ message }: { message: string }) => void toasts.push(message)
}))
const { GroupChatComposer } = await import('../../src/renderer/components/groups/GroupConversation')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Element.prototype.scrollIntoView ??= () => {}

const groupId = 'a'.repeat(32)
const channelId = 'c'.repeat(32)
const me = 'e'.repeat(32)
const botId = 'b'.repeat(32)
const BOX = JSON.stringify([groupId, channelId, me])
const coded = (code: string) => Object.assign(new Error(), { code })

const view = {
  group: {
    groupId,
    name: 'Atlas',
    revision: '1',
    myMemberId: me,
    role: 'member' as const,
    members: [{ memberId: me, name: 'Mina', role: 'member' as const }],
    bots: [{ botId, name: 'Helper', ownerMemberId: me, online: true }],
    channels: [{ channelId, name: 'general', adminsOnly: false, botIds: [botId], memberIds: [me] }]
  },
  channel: { channelId, name: 'general', adminsOnly: false, botIds: [botId], memberIds: [me] }
}

let host: HTMLElement
let root: Root
let revoked: string[]
let created: string[]

beforeEach(() => {
  toasts.length = 0
  revoked = []
  created = []
  let n = 0
  URL.createObjectURL = () => {
    const url = `blob:test-${++n}`
    created.push(url)
    return url
  }
  URL.revokeObjectURL = (url) => void revoked.push(url)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

function setup() {
  const fail = new Map<string, string>()
  const gone: string[] = []
  const hold: { method?: string; release?: () => void } = {}
  const sent: Array<{ text: string; mentions: string[]; fileIds: string[] }> = []
  const server = { offered: true }
  const asked: string[] = []
  let next = 0
  const files = createGroupFiles((async (method: string, input: { fileId?: string }) => {
    if (method === 'groups.files.offered') asked.push(method)
    if (hold.method === method) await new Promise<void>((resolve) => (hold.release = resolve))
    const code = fail.get(method)
    fail.delete(method)
    if (code) throw coded(code)
    if (method === 'groups.files.offered') return { offered: server.offered }
    if (method === 'groups.files.stage') return { fileId: `f${++next}` }
    if (method === 'groups.files.write') return { offset: '0', complete: true }
    if (method === 'groups.files.unstage') {
      if (input.fileId) gone.push(input.fileId)
      return {}
    }
    return {}
  }) as never)
  const store = createStore(() => ({
    drafts: new Map<string, GroupDraft>(),
    notKept: new Map(),
    live: 'on' as const,
    revision: 0,
    read: undefined as typeof view | undefined,
    owner: 'me' as string | undefined
  }))
  const chat = {
    store,
    files,
    key: () => BOX,
    edit(_view: typeof view, text: string, edit?: GroupEdit) {
      const before = store.getState().drafts.get(BOX) ?? ''
      const nextDraft = text ? editDraft(view as never, before, text, edit) : ''
      const drafts = new Map(store.getState().drafts)
      if (nextDraft) drafts.set(BOX, nextDraft)
      else drafts.delete(BOX)
      store.setState({ drafts })
    },
    send(_view: typeof view, text: string) {
      const current = store.getState().drafts.get(BOX) ?? text
      const ready = files.ready(BOX) ?? []
      sent.push({
        text: sentText(text, draftReply(current)),
        mentions: draftNames(current, channelBots(view as never)).mentions,
        fileIds: ready.map((one) => one.fileId)
      })
    }
  }
  const controls = { setClosed: (_next: boolean) => {} }
  function Harness() {
    const composerArea = useRef<HTMLDivElement | null>(null)
    const [closed, setClosed] = useState(false)
    controls.setClosed = setClosed
    const boxFiles = useComposerFiles(chat as never, view as never)
    const privacy: ComposerPrivacy = {
      closed,
      toggle: () => setClosed((current) => !current),
      ready: true,
      send: () => {}
    }
    return createElement(GroupChatComposer, {
      chat: chat as never,
      view: view as never,
      composerArea,
      disabled: false,
      privacy,
      files: boxFiles
    })
  }
  return {
    files,
    server,
    asked,
    store,
    chat,
    fail,
    gone,
    hold,
    sent,
    setClosed: (nextClosed: boolean) => act(() => controls.setClosed(nextClosed)),
    render: () => act(async () => root.render(createElement(Harness))),
    /** Opened, with its messages there: whether the Group takes files is asked then. */
    async open() {
      await act(async () => root.render(createElement(Harness)))
      await act(async () => store.setState({ read: view }))
    },
    async mount() {
      await act(async () => root.render(createElement(Harness)))
      // Whether the Group takes files is asked once the channel's messages are there.
      expect(files.store.getState().offered.has(groupId)).toBe(false)
      await act(async () => store.setState({ read: view }))
      await until(() => expect(files.store.getState().offered.get(groupId)).toBe(true))
    }
  }
}

const until = (check: () => void) => act(() => vi.waitFor(check))
const input = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (one) => one.getAttribute('aria-label') === label || one.textContent?.trim() === label
  )
const currentDraft = (store: ReturnType<typeof setup>['store']) => store.getState().drafts.get(BOX) ?? ''

async function type(value: string) {
  const node = input()
  await act(async () => {
    node.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
    node.setSelectionRange(value.length, value.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function paste(files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      files,
      types: ['Files'],
      getData: () => ''
    }
  })
  await act(async () => {
    input().dispatchEvent(event)
  })
}

async function drop(target: Element, files: File[]) {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      files,
      types: ['Files'],
      getData: () => ''
    }
  })
  await act(async () => {
    target.dispatchEvent(event)
  })
}

const composer = () => host.querySelector<HTMLElement>('.composer')!

const picture = () => new File(['png'], 'shot.png', { type: 'image/png' })

it('says why a pasted picture is not taken, keeps the words, and takes one once the server does', async () => {
  const s = setup()
  s.server.offered = false
  await s.open()
  await until(() => expect(s.files.store.getState().offered.get(groupId)).toBe(false))
  await type('Look at this')
  await paste([picture()])
  await drop(composer(), [picture()])
  expect(toasts).toHaveLength(2)
  expect(toasts[0]).toContain('server can’t take files')
  expect(button('Attach files')).toBeUndefined()
  expect(s.files.list(BOX)).toEqual([])
  expect(draftText(currentDraft(s.store))).toBe('Look at this')

  // The server was updated: the connection came back, and with it the button.
  s.server.offered = true
  await act(async () => s.store.setState({ live: 'reconnecting' as never }))
  await until(() => expect(button('Attach files')).toBeDefined())
  await paste([picture()])
  await until(() => expect(s.files.ready(BOX)).toHaveLength(1))
  expect(created).toHaveLength(1)
  expect(toasts).toHaveLength(2)
})

it('asks again after a failed check, on the next word of the service', async () => {
  const s = setup()
  s.fail.set('groups.files.offered', 'unavailable')
  await s.open()
  expect(button('Attach files')).toBeUndefined()
  await act(async () => useGroupsStore.setState((now) => ({ words: now.words + 1 })))
  await until(() => expect(button('Attach files')).toBeDefined())
})

it('asks nothing for a pasted picture before the messages are there, and a second one leaves the answer on its way', async () => {
  const s = setup()
  await s.render()
  await paste([picture()])
  expect(s.asked).toEqual([])
  expect(toasts).toHaveLength(1)
  s.hold.method = 'groups.files.offered'
  await s.open()
  await paste([picture()])
  s.hold.method = undefined
  await act(async () => s.hold.release!())
  await until(() => expect(button('Attach files')).toBeDefined())
  expect(s.asked).toEqual(['groups.files.offered'])
})

it('never takes a picture into a private message', async () => {
  const s = setup()
  await s.mount()
  s.setClosed(true)
  await paste([picture()])
  expect(toasts).toEqual(['Files can’t be sent privately yet.'])
  expect(s.files.list(BOX)).toEqual([])
})

it('attaches a dropped file without text, holds Send while adding, and sends once ready', async () => {
  const s = setup()
  await s.mount()
  s.hold.method = 'groups.files.write'
  await drop(composer(), [new File(['hello'], 'notes.txt', { type: 'text/plain' })])
  await until(() => expect(s.hold.release).toBeDefined())
  expect(s.files.list(BOX)[0]?.state).toBe('adding')
  expect(button('Send message')!.disabled).toBe(true)
  await act(async () => button('Send message')!.click())
  expect(s.sent).toEqual([])
  s.hold.method = undefined
  await act(async () => s.hold.release!())
  await until(() => expect(s.files.ready(BOX)).toHaveLength(1))
  expect(button('Send message')!.disabled).toBe(false)
  await act(async () => button('Send message')!.click())
  expect(s.sent).toEqual([{ text: '', mentions: [], fileIds: ['f1'] }])
})

it('inserts inline chips for pasted and dropped files in text, and removes one through its chip', async () => {
  const s = setup()
  await s.mount()
  await type('Read')
  await paste([new File(['first'], 'a.txt', { type: 'text/plain' })])
  input().setSelectionRange(input().value.length, input().value.length)
  await drop(input(), [new File(['second'], 'b.txt', { type: 'text/plain' })])
  await until(() => expect(s.files.ready(BOX)).toHaveLength(2))
  expect(sentText(draftText(currentDraft(s.store)))).toBe('Read a.txt b.txt')
  await act(async () => button('Remove a.txt')!.click())
  expect(s.gone).toEqual(['f1'])
  expect(sentText(draftText(currentDraft(s.store)))).toBe('Read b.txt')
  await act(async () => button('Send message')!.click())
  expect(s.sent).toEqual([{ text: 'Read b.txt', mentions: [], fileIds: ['f2'] }])
})

it('keeps other attached files and chips intact when Remove removes a warned file', async () => {
  const s = setup()
  await s.mount()
  await type('Compare')
  await paste([new File(['x'], 'beach.heic'), new File(['ok'], 'notes.txt', { type: 'text/plain' })])
  await until(() => expect(s.files.ready(BOX)).toHaveLength(2))
  await act(async () => button('Remove')!.click())
  expect(s.files.ready(BOX)).toMatchObject([{ name: 'notes.txt', fileId: 'f2' }])
  expect(s.gone).toEqual(['f1'])
  expect(sentText(draftText(currentDraft(s.store)))).toBe('Compare notes.txt')
})

it('blocks Send when staging fails and recovers when Try again succeeds', async () => {
  const s = setup()
  await s.mount()
  s.fail.set('groups.files.write', 'storage_unavailable')
  await drop(composer(), [new File(['report'], 'report.txt', { type: 'text/plain' })])
  await until(() => expect(s.files.list(BOX)[0]?.state).toBe('failed'))
  expect(s.gone).toEqual(['f1'])
  expect(host.querySelector('.composer-notice[data-tone="error"]')?.textContent).toContain(
    'There was no room on this computer for report.txt.'
  )
  expect(button('Send message')!.disabled).toBe(true)
  await act(async () => button('Try again')!.click())
  await until(() => expect(s.files.ready(BOX)).toMatchObject([{ fileId: 'f2' }]))
  expect(host.querySelector('.composer-notice[data-tone="error"]')).toBeNull()
  expect(button('Send message')!.disabled).toBe(false)
  await act(async () => button('Send message')!.click())
  expect(s.sent).toEqual([{ text: '', mentions: [], fileIds: ['f2'] }])
})

it('removes the inline chip and keeps mention offsets when Remove removes a warned file', async () => {
  const s = setup()
  await s.mount()
  await type('Look at')
  await paste([new File(['x'], 'beach.heic')])
  await until(() => expect(s.files.ready(BOX)).toHaveLength(1))
  // Add a real mention after the chip so we verify its offsets shift accurately.
  const withChip = draftText(currentDraft(s.store))
  const afterChip = `${withChip} @Helper`
  act(() => s.chat.edit(view, afterChip, { start: withChip.length + 1, end: withChip.length + 1, botId }))
  expect(host.textContent).toContain('beach.heic')
  expect(button('Remove')).toBeDefined()
  await act(async () => button('Remove')!.click())
  expect(s.files.list(BOX)).toEqual([])
  expect(draftText(currentDraft(s.store))).toBe('Look at @Helper')
  expect(draftNames(currentDraft(s.store), channelBots(view as never)).mentions).toEqual([botId])
  // Sending must not expand a stale chip to the removed file's name.
  await act(async () => button('Send message')!.click())
  expect(s.sent).toEqual([{ text: 'Look at @Helper', mentions: [botId], fileIds: [] }])
})

it('removes inline chips, keeps other files clear, and revokes preview URLs when Remove files runs in a locked box', async () => {
  const s = setup()
  await s.mount()
  await type('See')
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await paste([new File([pngHeader], 'shot.png', { type: 'image/png' })])
  await until(() => expect(s.files.ready(BOX)).toHaveLength(1))
  expect(created).toHaveLength(1)
  s.setClosed(true)
  expect(host.textContent).toContain('Files can’t be sent privately yet.')
  await act(async () => button('Remove files')!.click())
  expect(s.files.list(BOX)).toEqual([])
  expect(revoked).toContain(created[0]!)
  const remaining = draftText(currentDraft(s.store))
  expect(sentText(remaining)).toBe('See')
  expect(remaining).not.toContain('shot.png')
})
