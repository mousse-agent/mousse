// @vitest-environment jsdom
/**
 * "Regenerate title" in the command palette and on a recorded shortcut: it regenerates the open thread's title (a
 * thread on another computer by its qualified id), is not offered with no open thread, on a draft, in a bot's own chat
 * or while one is already running, and shows a failure or an unchanged title as a toast with Retry.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSummary } from '../../src/shared/chats'
import type { Thread } from '../../src/shared/types'

const toasts = vi.hoisted(() => [] as Array<{ message: string; action?: { label: string; run: () => void } }>)
vi.mock('../../src/renderer/components/ui/Toast', async (actual) => ({
  ...(await actual<object>()),
  showToast: (input: { message: string; action?: { label: string; run: () => void } }) => { toasts.push(input); return toasts.length }
}))

import { useAppCommands } from '../../src/renderer/commands/useAppCommands'
import { currentContext, isCommandRegistered, runCommand, useCommandRegistry } from '../../src/renderer/commands/commandRegistry'
import { attachCommandShortcuts } from '../../src/renderer/commands/useCommandShortcuts'
import { chooseCommandPaletteItem } from '../../src/renderer/commands/paletteActions'
import { buildPaletteGroups, eligibleCommands } from '../../src/renderer/commands/paletteItems'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useChatsStore } from '../../src/renderer/stores/chatsStore'
import { useTitleRegenerationStore } from '../../src/renderer/lib/titleRegeneration'
import { useInboxStore } from '../../src/renderer/components/automations/inbox/inboxStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-12-09T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name: 'Fix the login loop', createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })

const regenerateTitle = vi.fn(async (_threadId: string): Promise<void> => undefined)
let root: Root
let host: HTMLElement

function Commands() {
  useAppCommands()
  return null
}

function open(threads: Thread[], activeThreadId: string | null) {
  act(() => useAppStore.setState({ threads, activeThreadId }))
}

beforeEach(() => {
  toasts.length = 0
  regenerateTitle.mockReset().mockResolvedValue(undefined)
  ;(window as unknown as { mousse: unknown }).mousse = { platform: 'win32', threads: { regenerateTitle } }
  useCommandRegistry.setState({ handlers: new Map(), recording: false, overlays: [] })
  useTitleRegenerationStore.setState({ ids: new Set() })
  useChatsStore.setState({ snapshot: { agents: [], chats: [], devices: [] }, activeBotId: null, botThread: null, activeChatId: null })
  useInboxStore.setState({ pane: 'list', openRunId: null })
  useAppStore.setState({ sidebarMode: 'projects', scheduledOpen: false, paletteOpen: true, settingsOpen: false, shortcuts: {}, threads: [], activeThreadId: null, appInfo: { platform: 'win32', repoRoot: '', llmProvider: '' } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(Commands)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** The command row the palette shows for "regenerate", if any. */
function paletteRow() {
  const commands = eligibleCommands(currentContext('palette'), (id) => isCommandRegistered(id, 'palette'))
  const groups = buildPaletteGroups({ query: 'regenerate', commands, threads: [], projects: [] })
  return groups.find((group) => group.label === 'Commands')?.items.find((item) => item.kind === 'command' && item.id === 'thread.regenerateTitle')
}

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)) })

describe('Regenerate title from the palette', () => {
  it.each([
    ['a thread of this computer', 't1'],
    ['a thread on another computer', 'pc-2:t1']
  ])('regenerates the title of %s', async (_label, id) => {
    open([thread(id)], id)
    const row = paletteRow()
    expect(row).toMatchObject({ title: 'Regenerate title' })
    act(() => chooseCommandPaletteItem(row!))
    await settle()
    expect(regenerateTitle.mock.calls).toEqual([[id]])
  })

  it.each([
    ['no thread is open', () => open([thread('t1')], null)],
    ['the open thread is a draft', () => open([thread('t1', { startedAt: undefined, name: 'New thread' })], 't1')],
    ['the open thread is a bot’s own chat', () => {
      open([thread('t1')], 't1')
      useChatsStore.setState({ snapshot: { agents: [], chats: [{ id: 'c1', threadId: 't1' } as ChatSummary], devices: [] } })
    }],
    ['a bot’s chat opened after the thread, hiding it', () => {
      open([thread('t1')], 't1')
      useAppStore.setState({ sidebarMode: 'chats' })
      useChatsStore.setState({ activeBotId: 'b1', botThread: null })
    }]
  ])('is not offered when %s', async (_label, arrange) => {
    arrange()
    expect(paletteRow()).toBeUndefined()
    expect(runCommand('thread.regenerateTitle', 'palette')).toBe(false)
    await settle()
    expect(regenerateTitle).not.toHaveBeenCalled()
  })

  it('stays on a subagent thread and an archived thread', async () => {
    open([thread('parent'), thread('sub', { lineage: { parentThreadId: 'parent', rootThreadId: 'parent', relationship: 'subagent' } as Thread['lineage'], archivedAt: at })], 'sub')
    expect(paletteRow()).toBeDefined()
    act(() => chooseCommandPaletteItem(paletteRow()!))
    await settle()
    expect(regenerateTitle.mock.calls).toEqual([['sub']])
  })

  it.each([
    ['a bot’s thread shown in its chat pane', () => {
      useAppStore.setState({ sidebarMode: 'chats' })
      useChatsStore.setState({ activeBotId: 'b1', botThread: { botId: 'b1', threadId: 't1' } })
    }],
    ['a run’s thread shown by Automations over Chats', () => {
      useAppStore.setState({ sidebarMode: 'chats', scheduledOpen: true })
      useInboxStore.setState({ pane: 'run', openRunId: 'r1', inbox: { runs: [{ id: 'r1', threadId: 't1' }] } as never })
    }]
  ])('stays on %s', async (_label, arrange) => {
    open([thread('t1')], 't1')
    arrange()
    act(() => chooseCommandPaletteItem(paletteRow()!))
    await settle()
    expect(regenerateTitle.mock.calls).toEqual([['t1']])
  })

  it('makes one call while a regenerate is still running, and is offered again once it ends', async () => {
    const pending = Promise.withResolvers<void>()
    regenerateTitle.mockReturnValueOnce(pending.promise)
    open([thread('t1')], 't1')
    act(() => chooseCommandPaletteItem(paletteRow()!))
    expect(paletteRow()).toBeUndefined()
    expect(runCommand('thread.regenerateTitle', 'palette')).toBe(false)
    await act(async () => pending.resolve())
    expect(regenerateTitle).toHaveBeenCalledTimes(1)
    expect(paletteRow()).toBeDefined()
  })

  it('shows a failure with Retry, which tries again', async () => {
    regenerateTitle.mockRejectedValueOnce(new Error('Title request failed'))
    open([thread('t1')], 't1')
    act(() => chooseCommandPaletteItem(paletteRow()!))
    await settle()
    expect(toasts).toHaveLength(1)
    expect(toasts[0].message).toContain('Title request failed')
    expect(toasts[0].action?.label).toBe('Retry')
    act(() => toasts[0].action!.run())
    await settle()
    expect(regenerateTitle.mock.calls).toEqual([['t1'], ['t1']])
  })

  it('says when no different title came back', async () => {
    regenerateTitle.mockRejectedValueOnce({ code: 'title_unchanged', message: 'No different title was generated. Kept the current title.' })
    open([thread('t1')], 't1')
    act(() => chooseCommandPaletteItem(paletteRow()!))
    await settle()
    expect(toasts.map((toast) => toast.message)).toEqual(['No different title was generated. Kept the current title.'])
    expect(toasts[0].action?.label).toBe('Retry')
  })
})

describe('Regenerate title on a shortcut', () => {
  it('runs from a key the person bound to it', async () => {
    const detach = attachCommandShortcuts(window)
    act(() => useAppStore.setState({ shortcuts: { 'thread.regenerateTitle': 'Ctrl+Alt+T' } }))
    open([thread('t1')], 't1')
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', ctrlKey: true, altKey: true, bubbles: true, cancelable: true })) })
    await settle()
    detach()
    expect(regenerateTitle.mock.calls).toEqual([['t1']])
  })
})
