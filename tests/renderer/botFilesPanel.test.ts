// @vitest-environment jsdom
/**
 * #3033: a local bot's Files tab is the app's Files panel, on the folder the service names for that bot. Mounted with the
 * real chat, its side panel and the real Files panel (tree, search, editor binding, media), beside a thread's Files
 * panel kept mounted and hidden, as the app keeps it. Only the editors are stand-ins (Monaco needs a real window).
 *
 * Inputs: an empty folder; a file found by name and a line found by text; a text file edited and saved; a picture and a
 * video; the service refusing (an older one, a bot it does not keep); the answer for one bot or profile arriving after
 * the chat moved to another; a bot without a home thread; a file link of the window while both panels are mounted.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@monaco-editor/react', async () => {
  const { createElement: h } = await import('react')
  return {
    default: ({ value, onChange, options }: { value: string; onChange: (value: string) => void; options: { readOnly?: boolean; ariaLabel?: string } }) =>
      h('textarea', { className: 'editor-stub', value, readOnly: options.readOnly, 'aria-label': options.ariaLabel, onChange: (event: { currentTarget: HTMLTextAreaElement }) => onChange(event.currentTarget.value) })
  }
})
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownDocumentEditor: ({ value }: { value: string }) => h('div', { className: 'markdown-stub' }, value) }
})
vi.mock('../../src/renderer/components/media/VideoPlayer', async () => {
  const { createElement: h } = await import('react')
  return { VideoPlayer: ({ url }: { url: string }) => h('video', { src: url }) }
})
vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useFileWorkspaceStore } = await import('../../src/renderer/stores/filesStore')

const FOLDER = '/home/me/.mousse/profiles/p1/bots/files/trip'
const OTHER_FOLDER = '/home/me/.mousse/profiles/p1/bots/files/scout'
const trip = summary('trip', { name: 'Trip planner', homeThreadId: 'home-trip' })
const scout = summary('scout', { name: 'Scout', homeThreadId: 'home-scout' })
const scopeOf = (bot: { id: string; homeThreadId?: string }) => ({ threadId: bot.homeThreadId!, botId: bot.id })

let fake: FakeBots
let root: Root
let host: HTMLElement
/** The service's answer to `files.root` per bot (`refuse`: it names no folder; a promise: still on its way). */
let roots: Record<string, string | 'refuse' | Promise<string>>
let folders: Record<string, Array<{ name: string; path: string; kind: 'file' | 'directory' }>>
let fs: Record<string, ReturnType<typeof vi.fn>>
let getFilesRoot: ReturnType<typeof vi.fn>
const appInitial = useAppStore.getState()
const filesInitial = useFileWorkspaceStore.getState()
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await settle() }
const side = () => host.querySelector<HTMLElement>('aside.bot-side')!
const botFiles = () => host.querySelector<HTMLElement>('aside.bot-side .bot-side-files-host .files-panel')
const threadFiles = () => host.querySelector<HTMLElement>('[data-testid="thread-files"]')!
const rows = () => [...(botFiles()?.querySelectorAll<HTMLElement>('.file-tree-row') ?? [])].map((row) => row.textContent?.trim())
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
}

/** The chat with its side panel, and the thread's Files panel kept mounted and hidden, as the app has it. */
const Workspace = () => createElement(Fragment, null,
  createElement(ChatWorkspace),
  createElement('div', { 'data-testid': 'thread-files', hidden: true }, createElement(FilesPanel, { showing: false })))

async function openChat(bot = trip, bots = [trip, scout]) {
  fake.bots = bots
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(Workspace)))
  await act(async () => useChatsStore.getState().openBot(bot.id))
  await settle()
}
async function showFiles() {
  await click(button('Show side panel'))
  await click([...side().querySelectorAll<HTMLButtonElement>('.surface-picker .surface-menu-row')].find((row) => row.textContent === 'Files'))
}

beforeEach(() => {
  localStorage.clear()
  fake = fakeBots()
  roots = { trip: FOLDER, scout: OTHER_FOLDER }
  folders = { [FOLDER]: [{ name: 'notes', path: 'notes', kind: 'directory' }, { name: 'plan.md', path: 'plan.md', kind: 'file' }, { name: 'todo.txt', path: 'todo.txt', kind: 'file' }, { name: 'map.png', path: 'map.png', kind: 'file' }, { name: 'tour.mp4', path: 'tour.mp4', kind: 'file' }], [OTHER_FOLDER]: [{ name: 'scout.txt', path: 'scout.txt', kind: 'file' }] }
  const folderOf = (ref: unknown) => (ref && typeof ref === 'object' ? (ref as { botId: string }).botId === 'trip' ? FOLDER : OTHER_FOLDER : '/home/me')
  getFilesRoot = vi.fn(async (ref: unknown) => {
    // Only a scope that names the bot and its home thread gets its folder; a thread or nothing would be another folder.
    if (!ref || typeof ref !== 'object') return '/home/me'
    const { botId, threadId } = ref as { botId: string; threadId: string }
    const answer = roots[botId]
    if (answer === undefined || answer === 'refuse' || threadId !== `home-${botId}`) throw new Error("Error invoking remote method 'app:getFilesRoot': Error: This bot's files can't be opened here. Update Mousse, or open the bot on the computer that keeps it.")
    return answer
  })
  fs = {
    listDir: vi.fn(async (_dir: string, _project: unknown, ref: unknown) => (ref && typeof ref === 'object' ? folders[folderOf(ref)] ?? [] : [])),
    readFileInWorkspace: vi.fn(async (path: string, ref: unknown) => ({ content: path.endsWith('.md') ? '# Plan' : 'pack bags', workspaceRoot: folderOf(ref) })),
    readFileDetails: vi.fn(async () => ({ content: 'pack bags' })),
    readFile: vi.fn(async () => 'pack bags'),
    writeFile: vi.fn(async () => undefined),
    readAsset: vi.fn(async () => ({ data: new Uint8Array([0x89, 0x50]), mimeType: 'image/png', size: 2 })),
    assetStamp: vi.fn(async () => ({ size: 2, mtimeMs: 1 })),
    openMediaUrl: vi.fn(async () => ({ url: 'mousse-media://stream/1', mimeType: 'video/mp4', size: 10, mtimeMs: 1 })),
    releaseMediaUrl: vi.fn(async () => undefined),
    listDrives: vi.fn(async () => ({ home: '/home/me', drives: [{ path: '/', label: '/' }] })),
    search: vi.fn(async (query: string) => ({ root: FOLDER, source: 'walk', results: query ? [{ path: 'notes/plan.md', kind: 'file', score: 1, positions: [] }] : [], indexed: 5, indexedAt: null, truncated: false, indexing: false, complete: true })),
    grep: vi.fn(async () => ({ root: FOLDER, source: 'walk', matches: [{ path: 'todo.txt', line: 1, column: 1, matchLength: 4, text: 'pack bags', snippetStart: 0 }], filesWithMatches: 1, truncated: false, timedOut: false }))
  }
  installPreload(fake, { app: { setViewedBot: vi.fn(async () => undefined), getFilesRoot, getActiveProjectPath: vi.fn(async () => null) }, fs, localFiles: { open: vi.fn(async () => 'file' as const), showInFolder: vi.fn(async () => undefined) } })
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  URL.createObjectURL = vi.fn(() => 'blob:map')
  URL.revokeObjectURL = vi.fn()
  setBotsClient(fake.client)
  useAppStore.setState({ profileId: 'p1', activeThreadId: 't1', threads: [{ id: 't1', name: 'A thread', projectId: null } as never], sidebarMode: 'chats' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useAppStore.setState(appInitial, true)
  useFileWorkspaceStore.setState(filesInitial, true)
})

describe("a local bot's Files tab", () => {
  it('lists the folder the service named for this bot by its scope, inside that folder only, never by a guessed or browsed folder', async () => {
    fake.chats.trip = [message(1, { text: 'Saved `/somewhere/else/bots/files/trip/old.md`.' })]
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toEqual(['notes', 'plan.md', 'todo.txt', 'map.png', 'tour.mp4']))
    expect(getFilesRoot).toHaveBeenCalledWith(scopeOf(trip))
    // Every listing names the bot's scope and no folder of its own.
    const botListings = fs.listDir.mock.calls.filter((call) => typeof call[2] === 'object' && call[2])
    expect(botListings.length).toBeGreaterThan(0)
    expect(botListings.every((call) => call[2].botId === 'trip' && call[3] === undefined)).toBe(true)
    // No path bar to other folders, home or drives.
    expect(fs.listDrives).not.toHaveBeenCalled()
    expect(botFiles()!.querySelector('.files-path-input, [aria-label="Other places"]')).toBeNull()
    // The bot's home thread stays hidden and the chat stays in Chats.
    expect(useAppStore.getState()).toMatchObject({ sidebarMode: 'chats', activeThreadId: 't1' })
  })

  it('says an empty folder is empty', async () => {
    folders[FOLDER] = []
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(botFiles()!.textContent).toContain('Empty folder'))
  })

  it('finds a file by name with the bot\'s scope and no project, and opens the result in the panel', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('plan.md'))
    await click(button('Search files', botFiles()!))
    await type(botFiles()!.querySelector<HTMLInputElement>('.files-search-input')!, 'plan')
    await vi.waitFor(() => expect(fs.search).toHaveBeenCalledWith('plan', expect.anything(), undefined, scopeOf(trip)))
    await vi.waitFor(() => expect(botFiles()!.querySelector('[role="option"]')).not.toBeNull())
    await click(botFiles()!.querySelector('[role="option"]'))
    await vi.waitFor(() => expect(botFiles()!.querySelector('.markdown-stub')?.textContent).toBe('# Plan'))
    expect(fs.readFileInWorkspace).toHaveBeenCalledWith(`${FOLDER}/notes/plan.md`, scopeOf(trip), undefined)
  })

  it('searches text in its files with the bot\'s scope and opens the matching line', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('todo.txt'))
    await click(button('Search files', botFiles()!))
    await click(button('Search text in files instead', botFiles()!))
    const input = botFiles()!.querySelector<HTMLInputElement>('.files-search-input')!
    await type(input, 'pack')
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await settle()
    expect(fs.grep).toHaveBeenCalledWith('pack', expect.anything(), undefined, scopeOf(trip))
    await vi.waitFor(() => expect(botFiles()!.querySelector('[role="option"]')).not.toBeNull())
    await click(botFiles()!.querySelector('[role="option"]'))
    await vi.waitFor(() => expect(botFiles()!.querySelector<HTMLTextAreaElement>('.editor-stub')?.value).toBe('pack bags'))
    // The bot's panel opened it itself: the thread's panel got no file.
    expect(Object.values(useFileWorkspaceStore.getState().workspaces).filter((workspace) => workspace.openPaths.length).length).toBe(1)
  })

  it('edits a text file and saves it into the folder it was read from, by the bot\'s scope', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('todo.txt'))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes('todo.txt')))
    const editor = await vi.waitFor(() => { const found = botFiles()!.querySelector<HTMLTextAreaElement>('.editor-stub'); if (!found) throw new Error('no editor'); return found })
    expect(editor.readOnly).toBe(false)
    await type(editor, 'pack bags and maps')
    await act(async () => { editor.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })) })
    await vi.waitFor(() => expect(fs.writeFile).toHaveBeenCalledWith(`${FOLDER}/todo.txt`, 'pack bags and maps', undefined, scopeOf(trip), undefined, FOLDER), { timeout: 3000 })
  })

  it('shows a picture and streams a video from the bot\'s folder', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('map.png'))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes('map.png')))
    await vi.waitFor(() => expect(botFiles()!.querySelector('img')?.getAttribute('src')).toBe('blob:map'))
    expect(fs.readAsset).toHaveBeenCalledWith(`${FOLDER}/map.png`, undefined, scopeOf(trip), undefined, true)
    await click(button('Close preview', botFiles()!))
    await vi.waitFor(() => expect(rows()).toContain('tour.mp4'))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes('tour.mp4')))
    await vi.waitFor(() => expect(botFiles()!.querySelector('video')?.getAttribute('src')).toBe('mousse-media://stream/1'))
    expect(fs.openMediaUrl).toHaveBeenCalledWith(`${FOLDER}/tour.mp4`, undefined, scopeOf(trip), undefined, true)
  })

  it('an older service, or one that does not keep the bot, shows no folder: neither the thread\'s nor home', async () => {
    roots.trip = 'refuse'
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(botFiles()!.textContent).toContain("This bot's files can't be opened here"))
    expect(rows()).toEqual([])
    expect(fs.listDir.mock.calls.some((call) => typeof call[2] === 'object' && call[2])).toBe(false)
    expect(fs.listDrives).not.toHaveBeenCalled()
  })

  it('a bot without a home thread names no folder', async () => {
    const homeless = summary('trip', { name: 'Trip planner' })
    await openChat(homeless, [homeless])
    await showFiles()
    expect(side().textContent).toContain('files can’t be opened here')
    expect(getFilesRoot.mock.calls.some((call) => call[0] && typeof call[0] === 'object')).toBe(false)
  })

  it('a late answer for one bot never shows in another bot\'s chat, nor after the profile changed', async () => {
    let answerTrip!: (folder: string) => void
    roots.trip = new Promise<string>((resolve) => { answerTrip = resolve })
    await openChat()
    await showFiles()
    // Another bot's chat before the answer: that bot's folder, and the late answer changes nothing.
    await act(async () => useChatsStore.getState().openBot(scout.id))
    await settle()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toEqual(['scout.txt']))
    await act(async () => { answerTrip(FOLDER) })
    await settle()
    expect(rows()).toEqual(['scout.txt'])
    // A profile change while an answer is on its way: the answer is for the profile that asked.
    let answerScout!: (folder: string) => void
    roots.scout = new Promise<string>((resolve) => { answerScout = resolve })
    await act(async () => useAppStore.setState({ profileId: 'p2' }))
    await settle()
    expect(rows()).toEqual([])
    await act(async () => useAppStore.setState({ profileId: 'p1' }))
    await act(async () => { answerScout(OTHER_FOLDER) })
    await settle()
    expect(botFiles()?.textContent ?? '').not.toContain('/home/me')
  })

  it('leaves the window\'s file links to the thread\'s Files panel, kept mounted beside it', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('todo.txt'))
    await act(async () => { window.dispatchEvent(new CustomEvent('mousse:open-file', { detail: { path: 'readme.md' } })) })
    await settle()
    const workspaces = useFileWorkspaceStore.getState().workspaces
    const opened = Object.entries(workspaces).filter(([, workspace]) => workspace.openPaths.length)
    // One file opened, in the thread's own scope, never the bot's.
    expect(opened).toHaveLength(1)
    expect(opened[0]![0]).not.toContain('bot:')
    expect(threadFiles()).not.toBeNull()
  })

  // The panel goes away (the chat moved to another bot) with a picture or a stream still being read: it is released
  // when it arrives, as one that arrived before is. Edits made before leaving are saved to the bot they were made in.
  it.each([
    ['a picture that arrives after the chat left', 'map.png', true],
    ['a stream that arrives after the chat left', 'tour.mp4', true],
    ['a picture that arrived before the chat left', 'map.png', false],
    ['a stream that arrived before the chat left', 'tour.mp4', false]
  ])('releases %s', async (_name, file, late) => {
    const video = file.endsWith('.mp4')
    const read = video ? fs.openMediaUrl : fs.readAsset
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => { finish = resolve })
    read.mockImplementationOnce(async () => {
      await blocked
      return video ? { url: 'mousse-media://stream/late', mimeType: 'video/mp4', size: 10, mtimeMs: 1 } : { data: new Uint8Array([0x89, 0x50]), mimeType: 'image/png', size: 2 }
    })
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain(file))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes(file)))
    expect(read).toHaveBeenCalledTimes(1)
    if (!late) { await act(async () => finish()); await settle() }
    await act(async () => root.render(null))
    if (late) { await act(async () => finish()); await settle() }
    if (video) expect(fs.releaseMediaUrl).toHaveBeenCalledWith('mousse-media://stream/late')
    else expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:map')
  })

  it('saves edits to the bot they were made in when the chat leaves before autosave', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('todo.txt'))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes('todo.txt')))
    const editor = await vi.waitFor(() => { const found = botFiles()!.querySelector<HTMLTextAreaElement>('.editor-stub'); if (!found) throw new Error('no editor'); return found })
    await type(editor, 'remember me')
    await act(async () => root.render(null))
    await settle()
    expect(fs.writeFile).toHaveBeenCalledWith(`${FOLDER}/todo.txt`, 'remember me', undefined, scopeOf(trip), undefined, FOLDER)
  })

  it('a profile change still stops a pending save rather than writing to the other profile', async () => {
    await openChat()
    await showFiles()
    await vi.waitFor(() => expect(rows()).toContain('todo.txt'))
    await click([...botFiles()!.querySelectorAll('.file-tree-row')].find((row) => row.textContent?.includes('todo.txt')))
    const editor = await vi.waitFor(() => { const found = botFiles()!.querySelector<HTMLTextAreaElement>('.editor-stub'); if (!found) throw new Error('no editor'); return found })
    await type(editor, 'not for p2')
    await act(async () => useAppStore.setState({ profileId: 'p2' }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 900)) })
    expect(fs.writeFile).not.toHaveBeenCalled()
  })
})
