// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
/** Windows a broadcast reaches; empty unless a test opens one. */
const windows = vi.hoisted(() => [] as Array<{ isDestroyed: () => boolean; webContents: { id: number; send: (channel: string, data: unknown) => void } }>)
/** Where main keeps its own files (`app.getPath('userData')`): copies of other computers' attached files go there. */
const userData = vi.hoisted(() => ({ path: '' }))
/** Where the save dialog says to save; empty, it is closed without a choice. */
const saveDialog = vi.hoisted(() => ({ filePath: '' }))
/** What main listens to on `app`: a test announces a new window through `browser-window-created`. */
const appListeners = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>())
/** What answers `mousse-media://` requests: a video player's reads arrive there, outside any window's call. */
const mediaProtocol = vi.hoisted(() => ({ handle: undefined as undefined | ((request: Request) => Promise<Response>) }))

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => windows, fromWebContents: () => null },
  Notification: class {},
  app: { getPath: (name: string) => (name === 'userData' ? userData.path : ''), getVersion: () => '0.0.0', on: (event: string, listener: (...args: unknown[]) => void) => { appListeners.set(event, listener) } },
  shell: {},
  dialog: { showSaveDialog: async () => ({ canceled: !saveDialog.filePath, filePath: saveDialog.filePath }) },
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: { defaultSession: { protocol: { handle: (_scheme: string, handle: (request: Request) => Promise<Response>) => { mediaProtocol.handle = handle } } } },
  webContents: {}
}))

// These neighbours make their own daemon requests, separately from the thread rows.
vi.mock('../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { MmsProtocolError, type LocalMmsClient } from '../src/mms/protocol/client'
import { GUI_REQUIRED_METHODS, connectGuiClient, daemonSupports, readThreadEditorFile, writeThreadEditorFile } from '../src/main/mms/guiDaemonCompatibility'
import { FILE_WORKSPACE_BINDING_CAPABILITY, MMS_PROTOCOL_VERSION } from '../src/mms/protocol/types'
import { isQualifiedId, qualifyId } from '../src/shared/threadRef'
import type { TurnState } from '../src/shared/types'
import { useAppStore } from '../src/renderer/stores/appStore'
import { ThreadsSidebar } from '../src/renderer/components/ThreadsSidebar'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { ThreadRouter } from '../src/mms/bridge/routed/ThreadRouter'
import { phase6Daemon, piAdapter, PI } from './run/phase6Fixture'
import { ipcResult } from '../src/shared/ipcFailure'
import { REMOTE_BOT_FILE_PAGE_BYTES } from '../src/shared/bots/personal/remoteFiles'
import { HANDED_FILE_SAVE_PIECE_BYTES } from '../src/main/ipc/handedFiles'

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')
const OTHER_REMOTE = qualifyId(NODE, 'thread-2')

const calls: Array<{ method: string; params: unknown }> = []
const request = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
  calls.push({ method, params })
  if (method === 'orchestrator.answerQuestions' || method === 'orchestrator.dismissQuestions') return { ok: true }
  if (method === 'pty.isAlive') return { alive: true }
  if (method === 'git.cancelOperation') return { cancelled: true }
  if (method === 'workspace.getStatus') return { metadata: { branch: 'recorded', lifecycle: 'ready' }, execution: { projectPath: '/remote/worktree', branch: 'live-branch', lifecycle: 'ready' } }
  if (method === 'git.status') return { status: { isRepo: true, branch: 'project-main' } }
  if (method === 'providers.instances.setSecret') return { snapshot: { instanceId: 'pi:openai' } }
  return {}
})
const snapshotThread = vi.fn(async (threadId: string) => {
  calls.push({ method: 'snapshot', params: { threadId } })
  return { messages: [], queue: [], claimed: [], activeTurn: { active: false, running: false }, connectionFailed: false }
})
const presentation = new PresentationState()
/** Services the handlers under test do not use: every method does nothing. */
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })
let legacyClient: LocalMmsClient | undefined
/** The editor's reads and saves as `GuiMmsController` makes them, over a service that binds this computer's files. */
const editorClient = { hello: { capabilities: [FILE_WORKSPACE_BINDING_CAPABILITY] }, request } as unknown as Pick<LocalMmsClient, 'hello' | 'request'>
/** Whether the window's service granted `INCOGNITO_THREADS_CAPABILITY` (`GuiMmsController.incognitoForSender`). */
let incognitoGranted = true
const guiMms = {
  request,
  incognitoForSender: () => incognitoGranted,
  readThreadEditorFile: (params: Record<string, unknown>, expectedRoot?: string) => readThreadEditorFile(editorClient, params, expectedRoot),
  writeThreadEditorFile: (params: Record<string, unknown>, expectedRoot?: string) => writeThreadEditorFile(editorClient, params, expectedRoot),
  supports: async (method: string) => legacyClient ? daemonSupports(legacyClient, method) : true,
  snapshotThread,
  runWithSender: (_sender: unknown, run: () => unknown) => run(),
  getCurrentSenderId: () => null,
  getWindowBindingForSender: () => undefined,
  getBaseBinding: () => undefined
}

/** The window every `invoke` comes from: open, on its first page. */
const windowSender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler for ${channel}`)
  // As the window receives what main answered: Electron passes only the message of a thrown error, and the preload
  // throws a failure main answered with its code and details.
  return Promise.resolve(handler({ sender: windowSender }, ...args)).then(ipcResult, (error: unknown) => {
    throw new Error(`Error invoking remote method '${channel}': ${String(error)}`)
  })
}
const sent = (method: string) => calls.filter((call) => call.method === method)

beforeAll(() => {
  expect(isQualifiedId(REMOTE)).toBe(true)
  userData.path = mkdtempSync(join(tmpdir(), 'gui-ipc-user-data-'))
  registerGuiIpc({ guiMms: inert(guiMms), presentation, settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
})
beforeEach(() => { calls.length = 0; windows.length = 0; presentation.setActiveThreadId(null) })
afterEach(() => { legacyClient = undefined; incognitoGranted = true; vi.restoreAllMocks() })

it('forwards the selected bot and answer kind through the thread-create handler', async () => {
  const answeredAs = { botId: 'garden-helper', kind: 'quick_chat' }
  const thread = { id: 'new-thread', name: 'Garden', answeredAs: { ...answeredAs, name: 'Garden helper' } }
  request.mockImplementationOnce(async (method, params) => {
    calls.push({ method, params })
    return { thread, threads: [thread] }
  })
  await expect(invoke('threads:create', 'Garden', undefined, { answeredAs })).resolves.toEqual(thread)
  expect(sent('threads.create')).toEqual([{ method: 'threads.create', params: { name: 'Garden', projectId: undefined, answeredAs } }])
})

describe('incognito chats and the service the window talks to (#3164)', () => {
  const usual = request.getMockImplementation()!
  afterEach(() => { request.mockImplementation(usual) })

  it('says whether the service makes them, and makes one only when it does', async () => {
    const thread = { id: 'inc', name: 'New Chat', localOnly: true, incognito: true }
    request.mockImplementation(async (method, params) => {
      calls.push({ method, params })
      return method === 'threads.create' ? { thread, threads: [thread] } : {}
    })
    await expect(invoke('threads:incognitoSupported')).resolves.toBe(true)
    await expect(invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognito: true })).resolves.toEqual(thread)
    // Asked private too, and only of a connection that offers incognito chats as it sends the create.
    expect(sent('threads.create')).toEqual([{ method: 'threads.create', params: { name: 'New Chat', projectId: undefined, worktreeEnabled: false, incognito: true, localOnly: true } }])
    expect(request.mock.calls.filter(([method]) => method === 'threads.create').at(-1)?.[3]).toEqual({ requires: 'threads.incognito.v1' })

    // An older service would keep it as an ordinary thread, which other devices see: nothing is made.
    calls.length = 0
    incognitoGranted = false
    await expect(invoke('threads:incognitoSupported')).resolves.toBe(false)
    await expect(invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognito: true })).rejects.toThrow(/Incognito chats need an updated Mousse service/)
    await expect(invoke('threads:createAndSelect', undefined, undefined, { worktreeEnabled: false, incognito: true })).rejects.toThrow(/Incognito chats need an updated Mousse service/)
    expect(sent('threads.create')).toEqual([])
    // An ordinary chat is made as before.
    await invoke('threads:create', undefined, undefined, { worktreeEnabled: false })
    expect(sent('threads.create')).toHaveLength(1)
  })

  // A service restarted since the window last asked may be an older one: the connection that sends the create decides.
  it('refuses the create when the connection that sends it does not offer incognito chats, whatever the window was told', async () => {
    request.mockImplementation(async (method: string, params?: unknown, _timeout?: unknown, options?: { requires?: string }) => {
      if (options?.requires) throw Object.assign(new Error(`The Mousse service does not offer ${options.requires}`), { code: 'capability_missing' })
      calls.push({ method, params })
      return {}
    })
    incognitoGranted = true
    await expect(invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognito: true })).rejects.toThrow(/Incognito chats need an updated Mousse service/)
    await expect(invoke('threads:createAndSelect', undefined, undefined, { worktreeEnabled: false, incognito: true })).rejects.toThrow(/Incognito chats need an updated Mousse service/)
    expect(sent('threads.create')).toEqual([])
  })

  // A new chat with Incognito on browses under its draft key; the chat its send makes takes that session, once.
  it('gives the chat an incognito create makes its draft\'s browser session, once, and never on an ordinary create', async () => {
    const { incognitoThreads } = await import('../src/main/incognitoThreads')
    const made = (thread: Record<string, unknown>) => request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return method === 'threads.create' ? { thread, threads: [thread] } : {}
    })
    const unbound = guiMms.getWindowBindingForSender
    guiMms.getWindowBindingForSender = (() => ({ profileId: 'prf_bind', epoch: 1 })) as never
    try {
      made({ id: 'inc_made', name: 'New Chat', incognito: true, localOnly: true })
      await invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognito: true, incognitoDraft: 'incognito-draft-abc' })
      expect(incognitoThreads.chatOfDraft('prf_bind', 'incognito-draft-abc')).toBe('inc_made')
      // The draft key is the window's and main's: the service is never sent it.
      expect(JSON.stringify(sent('threads.create'))).not.toContain('incognito-draft')
      // Once: a later create naming the same draft does not take its session.
      made({ id: 'inc_other', name: 'New Chat', incognito: true, localOnly: true })
      await invoke('threads:createAndSelect', undefined, undefined, { worktreeEnabled: false, incognito: true, incognitoDraft: 'incognito-draft-abc' })
      expect(incognitoThreads.chatOfDraft('prf_bind', 'incognito-draft-abc')).toBe('inc_made')
      // An ordinary create, or a key that is no draft's, binds nothing.
      made({ id: 'plain_made', name: 'New Chat' })
      await invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognitoDraft: 'incognito-draft-def' })
      expect(incognitoThreads.chatOfDraft('prf_bind', 'incognito-draft-def')).toBeUndefined()
      made({ id: 'inc_third', name: 'New Chat', incognito: true, localOnly: true })
      await invoke('threads:create', undefined, undefined, { worktreeEnabled: false, incognito: true, incognitoDraft: 'plain_made' })
      expect(incognitoThreads.chatOfDraft('prf_bind', 'plain_made')).toBeUndefined()
    } finally {
      guiMms.getWindowBindingForSender = unbound
    }
  })

  it('takes a left chat back for Undo, and says when its delete has begun', async () => {
    request.mockImplementation(async (method, params) => {
      calls.push({ method, params })
      return method === 'threads.focus' ? { routed: false, focused: false, deleted: true } : {}
    })
    await expect(invoke('threads:reopen', 'inc')).resolves.toEqual({ deleted: true })
    expect(sent('threads.focus')).toEqual([{ method: 'threads.focus', params: { threadId: 'inc', focused: true } }])
    request.mockImplementation(async (method, params) => {
      calls.push({ method, params })
      return method === 'threads.focus' ? { routed: false, focused: true } : {}
    })
    await expect(invoke('threads:reopen', 'inc')).resolves.toEqual({ deleted: false })
  })
})

describe('calls about a request name the thread for the router', () => {
  it('forwards the thread id given by the window', async () => {
    await invoke('orchestrator:answerQuestions', 'req-1', { a: 'yes' }, REMOTE)
    await invoke('orchestrator:answerQuestionsDetailed', 'req-2', { a: 'no' }, REMOTE)
    await invoke('orchestrator:dismissQuestions', 'req-3', REMOTE)
    await invoke('git:cancelOperation', 'op-1', REMOTE)
    await invoke('pty:isAlive', 'pty-1', REMOTE)
    await invoke('pty:lookup', 'pty-2', REMOTE)
    await invoke('pty:detach', 'pty-3', REMOTE)
    // The sidebar reads which threads of another computer wait on an approval there, one thread at a time.
    await invoke('orchestrator:pendingQuestions', REMOTE)
    // Each answer carries a key of its own, which its tries share (`questionAnswerSender`).
    const keys = calls.slice(0, 2).map((call) => (call.params as { clientRequestId?: unknown }).clientRequestId)
    expect(keys.every((key) => typeof key === 'string' && key.length > 0)).toBe(true)
    expect(keys[0]).not.toBe(keys[1])
    expect(calls).toEqual([
      { method: 'orchestrator.answerQuestions', params: { requestId: 'req-1', answers: { a: 'yes' }, threadId: REMOTE, clientRequestId: keys[0] } },
      { method: 'orchestrator.answerQuestions', params: { requestId: 'req-2', answers: { a: 'no' }, threadId: REMOTE, clientRequestId: keys[1] } },
      { method: 'orchestrator.dismissQuestions', params: { requestId: 'req-3', threadId: REMOTE } },
      { method: 'git.cancelOperation', params: { operationId: 'op-1', threadId: REMOTE } },
      { method: 'pty.isAlive', params: { ptyId: 'pty-1', threadId: REMOTE } },
      { method: 'pty.lookup', params: { ptyId: 'pty-2', threadId: REMOTE } },
      { method: 'pty.detach', params: { ptyId: 'pty-3', threadId: REMOTE } },
      { method: 'orchestrator.pendingQuestions', params: { threadId: REMOTE } }
    ])
  })

  it('sends an answer again with the same key while the computer that asked is busy, and the window hears it was taken', async () => {
    let busy = 2
    const usual = request.getMockImplementation()!
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method !== 'orchestrator.answerQuestions') return {}
      if (busy-- > 0) throw new MmsProtocolError('rate_limited', 'Desk is busy. Try again in a moment.')
      return { ok: true }
    })
    try {
      await expect(invoke('orchestrator:answerQuestionsDetailed', 'req-9', { a: 'yes' }, REMOTE)).resolves.toEqual({ ok: true })
    } finally {
      request.mockImplementation(usual)
    }
    const tries = calls.filter((call) => call.method === 'orchestrator.answerQuestions')
    expect(tries).toHaveLength(3)
    // The yes-or-no call rejects an answer refused on the way, so a caller that keeps its prompt on a failure still does.
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method === 'orchestrator.answerQuestions') throw new MmsProtocolError('forbidden', 'You cannot answer this.')
      return {}
    })
    try {
      await expect(invoke('orchestrator:answerQuestions', 'req-10', { a: 'yes' }, REMOTE)).rejects.toThrow('You cannot answer this.')
    } finally {
      request.mockImplementation(usual)
    }
    expect(new Set(tries.map((call) => (call.params as { clientRequestId: string }).clientRequestId)).size).toBe(1)
  })

  it('leaves the key out when no thread, or an empty one, is given', async () => {
    await invoke('orchestrator:answerQuestions', 'req-1', { a: 'yes' })
    await invoke('orchestrator:dismissQuestions', 'req-3', '')
    await invoke('git:cancelOperation', 'op-1')
    await invoke('pty:isAlive', 'pty-1')
    await invoke('pty:lookup', 'pty-2', undefined)
    await invoke('orchestrator:pendingQuestions')
    for (const call of calls) expect(Object.keys(call.params as object)).not.toContain('threadId')
    expect(calls.map((call) => call.method)).toEqual(['orchestrator.answerQuestions', 'orchestrator.dismissQuestions', 'git.cancelOperation', 'pty.isAlive', 'pty.lookup', 'orchestrator.pendingQuestions'])
  })

  it("names the project when a Git action of a project's folder is cancelled, and only when one is given", async () => {
    const project = qualifyId(NODE, 'project-1')
    await invoke('git:cancelOperation', 'op-1', undefined, project)
    await invoke('git:cancelOperation', 'op-2', undefined, '')
    await invoke('git:cancelOperation', 'op-3')
    expect(calls).toEqual([
      { method: 'git.cancelOperation', params: { operationId: 'op-1', projectId: project } },
      { method: 'git.cancelOperation', params: { operationId: 'op-2' } },
      { method: 'git.cancelOperation', params: { operationId: 'op-3' } }
    ])
  })
})

describe('a terminal on another computer', () => {
  it('names the thread for typing, resizing and stopping, and leaves it out for a local terminal', async () => {
    await invoke('pty:write', 'pty-1', 'ls\r', REMOTE)
    await invoke('pty:resize', 'pty-1', 100, 30, REMOTE)
    await invoke('pty:kill', 'pty-1', REMOTE)
    await invoke('pty:write', 'pty-2', 'x')
    await invoke('pty:resize', 'pty-2', 80, 24)
    await invoke('pty:kill', 'pty-2', '')
    expect(calls).toEqual([
      { method: 'pty.write', params: { ptyId: 'pty-1', data: 'ls\r', threadId: REMOTE } },
      { method: 'pty.resize', params: { ptyId: 'pty-1', cols: 100, rows: 30, threadId: REMOTE } },
      { method: 'pty.kill', params: { ptyId: 'pty-1', threadId: REMOTE } },
      { method: 'pty.write', params: { ptyId: 'pty-2', data: 'x' } },
      { method: 'pty.resize', params: { ptyId: 'pty-2', cols: 80, rows: 24 } },
      { method: 'pty.kill', params: { ptyId: 'pty-2' } }
    ])
  })

  it('opens it with the folder, command, arguments and environment the window names, and sends only what is set', async () => {
    presentation.setActiveThreadId(REMOTE)
    const request = { agentId: '__project-shell__:tab', cwd: 'C:\\here', command: 'x', env: { A: 'b' }, shellArgs: ['-c'] }
    await invoke('pty:create', request)
    expect(sent('pty.create')[0].params).toEqual({ threadId: REMOTE, ...request })
    // Nothing named, nothing sent: a computer from before opens it as it always did.
    calls.length = 0
    await invoke('pty:create', { agentId: '__project-shell__:tab' })
    expect(Object.keys(sent('pty.create')[0].params as object).sort()).toEqual(['agentId', 'threadId'])
    // A terminal of this computer is opened as it always was.
    calls.length = 0
    presentation.setActiveThreadId('local-thread')
    await invoke('pty:create', request)
    expect(sent('pty.create')[0].params).toEqual({ threadId: 'local-thread', ...request })
  })

  it('opens it on the thread its tab names, not the one the window shows, and on none for a tab of no thread', async () => {
    presentation.setActiveThreadId('shown-thread')
    await invoke('pty:create', { agentId: '__project-shell__:a', threadId: 'tab-thread', cwd: 'C:\\here' })
    await invoke('pty:create', { agentId: '__project-shell__:b', threadId: null, cwd: 'C:\\here' })
    // A tab of a thread on another computer opens on that thread too, with the folder it names there.
    await invoke('pty:create', { agentId: '__project-shell__:c', threadId: REMOTE, cwd: 'C:\\here' })
    expect(sent('pty.create').map((call) => call.params)).toEqual([
      { threadId: 'tab-thread', agentId: '__project-shell__:a', cwd: 'C:\\here' },
      { threadId: '__unbound__', agentId: '__project-shell__:b', cwd: 'C:\\here' },
      { threadId: REMOTE, agentId: '__project-shell__:c', cwd: 'C:\\here' }
    ])
    await expect(invoke('pty:create', { agentId: '__project-shell__:d', threadId: 42 })).rejects.toThrow('Invalid terminal thread')
  })

  it('sends a shell of this computer that names no folder with no folder (the service starts it at home), and one that names its checkout there', async () => {
    // "Local terminal" in a thread of another computer: no thread, here or there.
    presentation.setActiveThreadId(REMOTE)
    await invoke('pty:create', { agentId: '__project-shell__:e', threadId: null })
    await invoke('pty:create', { agentId: '__project-shell__:f', threadId: null, cwd: 'J:\work\app' })
    expect(sent('pty.create').map((call) => call.params)).toEqual([
      { threadId: '__unbound__', agentId: '__project-shell__:e' },
      { threadId: '__unbound__', agentId: '__project-shell__:f', cwd: 'J:\work\app' }
    ])
  })

  it('lists the terminals of the thread the panel names, not the one the window shows now', async () => {
    presentation.setActiveThreadId('local-thread')
    await invoke('pty:list', REMOTE)
    await invoke('pty:list')
    expect(sent('pty.list').map((call) => call.params)).toEqual([{ threadId: REMOTE }, { threadId: 'local-thread' }])
    await expect(invoke('pty:list', 42)).rejects.toThrow('Invalid terminal thread')
  })
})

describe('selecting a thread on another computer', () => {
  it('holds it open before reading it, and lets go of it when the selection moves on', async () => {
    await invoke('threads:select', REMOTE)
    // Opening it clears its Done on the computer that owns it.
    expect(calls.map((call) => call.method)).toEqual(['threads.focus', 'threads.markSeen', 'snapshot'])
    expect(calls[0].params).toEqual({ threadId: REMOTE, focused: true })
    expect(calls[1].params).toEqual({ threadId: REMOTE })
    calls.length = 0
    await invoke('threads:select', OTHER_REMOTE)
    expect(sent('threads.focus').map((call) => call.params)).toEqual([
      { threadId: REMOTE, focused: false },
      { threadId: OTHER_REMOTE, focused: true }
    ])
    calls.length = 0
    await invoke('threads:select', 'local-thread')
    // A thread of this computer is marked shown (it stays loaded in the daemon); nothing waits for that.
    expect(calls.map((call) => call.params)).toEqual([{ threadId: OTHER_REMOTE, focused: false }, { threadId: 'local-thread', focused: true }, { threadId: 'local-thread' }, { threadId: 'local-thread' }])
  })

  it('marks a thread of this computer shown, and the one it leaves not shown, without waiting', async () => {
    await invoke('threads:select', 'local-a')
    await invoke('threads:select', 'local-b')
    expect(sent('threads.focus').map((call) => call.params)).toEqual([
      { threadId: 'local-a', focused: true },
      { threadId: 'local-a', focused: false },
      { threadId: 'local-b', focused: true }
    ])
    expect(calls.map((call) => call.method)).toEqual(['threads.focus', 'threads.markSeen', 'snapshot', 'threads.focus', 'threads.focus', 'threads.markSeen', 'snapshot'])
    expect(sent('threads.markSeen').map((call) => call.params)).toEqual([{ threadId: 'local-a' }, { threadId: 'local-b' }])
  })

  // An incognito chat is deleted once no window shows it (#3164): the blank new chat shows no thread.
  it('lets go of the thread it showed when it shows the blank new chat, unless its side panel still shows it', async () => {
    await invoke('threads:select', 'local-a')
    calls.length = 0
    await invoke('threads:showNone')
    expect(sent('threads.focus').map((call) => call.params)).toEqual([{ threadId: 'local-a', focused: false }])
    expect(presentation.getActiveThreadId()).toBeNull()
    // Nothing is shown now: showing the blank new chat again lets go of nothing more.
    calls.length = 0
    await invoke('threads:showNone')
    expect(sent('threads.focus')).toEqual([])
    await invoke('threads:select', 'local-b')
    presentation.setSideThreadFocused('local-b', true)
    calls.length = 0
    await invoke('threads:showNone')
    expect(sent('threads.focus')).toEqual([])
    presentation.setSideThreadFocused('local-b', false)
  })

  /** Calls made from here on come from the window whose page is `senderId` (`getCurrentSenderId`). */
  const fromWindow = (senderId: number | null) => { (guiMms as { getCurrentSenderId: () => number | null }).getCurrentSenderId = () => senderId }

  it('leaves the selection another window is still opening alone when it shows the blank new chat', async () => {
    const received: Array<{ channel: string; data: unknown }> = []
    windows.push({ isDestroyed: () => false, webContents: { id: 7, send: (channel, data) => { received.push({ channel, data }) } } })
    let answer: ((snapshot: unknown) => void) | undefined
    snapshotThread.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }) as ReturnType<typeof snapshotThread>)
    try {
      fromWindow(41)
      const selecting = invoke('threads:select', 'local-a')
      await vi.waitFor(() => expect(answer).toBeDefined())
      // Window 42 shows the blank new chat while window 41 waits for its thread.
      fromWindow(42)
      await invoke('threads:showNone')
      fromWindow(41)
      answer!({ messages: [], queue: [], claimed: [], activeTurn: { active: true, running: false }, connectionFailed: false, pendingQuestions: [{ requestId: 'req-41', questions: [{ id: 'q', prompt: 'Which?', options: [] }] }] })
      await selecting
      // Window 41 still takes in the thread it opened (its waiting question reaches the windows).
      expect(received.filter((entry) => entry.channel === 'orchestrator:questionsPending').map((entry) => (entry.data as { requestId: string }).requestId)).toEqual(['req-41'])
    } finally {
      fromWindow(null)
    }
  })

  // An incognito chat is deleted once no window shows it: a page that reloads with one in its side panel lets go of it.
  // The selection stays for the new page, which catches up on it and focuses it again once loaded.
  it('lets go of the threads a window showed, side panel included, when its page reloads, and the new page focuses its selection again', async () => {
    const contents = Object.assign(new EventEmitter(), { id: 43, send: () => undefined })
    const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
    appListeners.get('browser-window-created')?.({}, win)
    try {
      fromWindow(43)
      await invoke('threads:select', 'local-a')
      await invoke('threads:focus', 'side-b', true)
      calls.length = 0
      // A move within the page keeps what it shows.
      contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
      contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
      expect(sent('threads.focus')).toEqual([])
      contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
      await vi.waitFor(() => expect(sent('threads.focus').map((call) => call.params)).toEqual([
        { threadId: 'local-a', focused: false },
        { threadId: 'side-b', focused: false }
      ]))
      // The new page shows the selection, not the side panel's thread: once loaded, the selection alone is focused again.
      calls.length = 0
      contents.emit('did-finish-load')
      await vi.waitFor(() => expect(sent('threads.focus').map((call) => call.params)).toEqual([{ threadId: 'local-a', focused: true }]))
      calls.length = 0
      await invoke('threads:select', 'local-c')
      expect(sent('threads.focus').map((call) => call.params)).toEqual([{ threadId: 'local-a', focused: false }, { threadId: 'local-c', focused: true }])
      // A crashed page lets go too, and its replacement focuses the selection again once loaded.
      calls.length = 0
      contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
      await vi.waitFor(() => expect(sent('threads.focus').map((call) => call.params)).toEqual([{ threadId: 'local-c', focused: false }]))
      calls.length = 0
      contents.emit('did-finish-load')
      await vi.waitFor(() => expect(sent('threads.focus').map((call) => call.params)).toEqual([{ threadId: 'local-c', focused: true }]))
      // A load with nothing let go focuses nothing.
      calls.length = 0
      contents.emit('did-finish-load')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sent('threads.focus')).toEqual([])
    } finally {
      fromWindow(null)
    }
  })

  it('names the thread its waiting questions belong to, so a window showing another thread drops them', async () => {
    const received: Array<{ channel: string; data: unknown }> = []
    windows.push({ isDestroyed: () => false, webContents: { id: 7, send: (channel, data) => { received.push({ channel, data }) } } })
    snapshotThread.mockImplementationOnce(async (threadId: string) => ({
      messages: [], queue: [], claimed: [], activeTurn: { active: true, running: false }, connectionFailed: false,
      pendingQuestions: [{ requestId: 'req-a', questions: [{ id: 'q', prompt: 'Which?', options: [] }] }]
    }) as unknown as Awaited<ReturnType<typeof snapshotThread>>)
    await invoke('threads:select', 'local-a')
    expect(received.filter((entry) => entry.channel === 'orchestrator:questionsPending').map((entry) => entry.data)).toEqual([
      { requestId: 'req-a', questions: [{ id: 'q', prompt: 'Which?', options: [] }], threadId: 'local-a' }
    ])
  })

  it('still shows the thread when the hold fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw Object.assign(new Error('secret detail'), { code: 'node_unreachable' })
    })
    await invoke('threads:select', REMOTE)
    expect(sent('snapshot')).toEqual([{ method: 'snapshot', params: { threadId: REMOTE } }])
    expect(warn).toHaveBeenCalledWith('threads.focus failed:', 'node_unreachable')
  })
})

describe('a side chat of a thread on another computer', () => {
  it('is forked there as a side chat, and held in view while a window shows it', async () => {
    const side = qualifyId(NODE, 'side-1')
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return { threadId: side }
    })
    await expect(invoke('threads:newSideChat', REMOTE)).resolves.toEqual({ threadId: side })
    expect(sent('thread.fork').map((call) => call.params)).toEqual([expect.objectContaining({ sourceThreadId: REMOTE, sideChat: true })])

    await invoke('threads:focus', side, true)
    await invoke('threads:focus', side, false)
    // A side chat of this computer's thread is held the same way, so the daemon keeps it loaded while it is shown.
    await invoke('threads:focus', 'local-side', true)
    expect(sent('threads.focus').map((call) => call.params)).toEqual([
      { threadId: side, focused: true },
      { threadId: side, focused: false },
      { threadId: 'local-side', focused: true }
    ])
  })
})

describe('a chat is created on another computer', () => {
  it('names the computer for the daemon, and only when one is picked', async () => {
    const project = qualifyId(NODE, 'project-1')
    await invoke('threads:create', 'Fix it', project, { worktreeEnabled: true, node: NODE })
    await invoke('threads:create', 'Fix it', undefined, { worktreeEnabled: false })
    await invoke('threads:create', undefined, undefined, { node: '' })
    expect(sent('threads.create').map((call) => call.params)).toEqual([
      { name: 'Fix it', projectId: project, worktreeEnabled: true, node: NODE },
      { name: 'Fix it', projectId: undefined, worktreeEnabled: false },
      // No choice made: none is sent, and the daemon decides.
      { name: 'New Chat', projectId: undefined }
    ])
  })

  it("asks for the project's remembered choices only on this computer", async () => {
    await invoke('threads:create', undefined, 'project-1', { rememberedChoices: true })
    await invoke('threads:create', undefined, qualifyId(NODE, 'project-1'), { rememberedChoices: true, node: NODE })
    expect(sent('threads.create').map((call) => call.params)).toEqual([
      { name: 'New Chat', projectId: 'project-1', rememberedChoices: true },
      // Another computer is never asked: its create refuses keys it does not know.
      { name: 'New Chat', projectId: qualifyId(NODE, 'project-1'), node: NODE }
    ])
  })

  it('makes a thread here with the model and mode the composer shows; another computer gets them set afterwards', async () => {
    const model = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
    await invoke('threads:create', undefined, 'project-1', { worktreeEnabled: true, model, permissionMode: 'ask' })
    await invoke('threads:create', undefined, qualifyId(NODE, 'project-1'), { worktreeEnabled: true, model, permissionMode: 'ask', node: NODE })
    expect(sent('threads.create').map((call) => call.params)).toEqual([
      { name: 'New Chat', projectId: 'project-1', worktreeEnabled: true, model, permissionMode: 'ask' },
      { name: 'New Chat', projectId: qualifyId(NODE, 'project-1'), worktreeEnabled: true, node: NODE }
    ])
  })

  it('sends the base branch of a new worktree to the computer that makes it, this one or another', async () => {
    await invoke('threads:create', undefined, 'project-1', { worktreeEnabled: true, baseBranch: 'feat/x' })
    await invoke('threads:create', undefined, qualifyId(NODE, 'project-1'), { worktreeEnabled: true, baseBranch: 'feat/x', node: NODE })
    expect(sent('threads.create').map((call) => call.params)).toEqual([
      { name: 'New Chat', projectId: 'project-1', worktreeEnabled: true, baseBranch: 'feat/x' },
      // Another computer too old to take it refuses the create in words (`threads.create` v6).
      { name: 'New Chat', projectId: qualifyId(NODE, 'project-1'), worktreeEnabled: true, baseBranch: 'feat/x', node: NODE }
    ])
  })

  it('lists a chat made for a message at once on this computer, and leaves that to the other computer', async () => {
    await invoke('threads:create', undefined, undefined, { worktreeEnabled: false, started: true })
    await invoke('threads:create', undefined, qualifyId(NODE, 'project-1'), { node: NODE, started: true })
    expect(sent('threads.create').map((call) => call.params)).toEqual([
      { name: 'New Chat', projectId: undefined, worktreeEnabled: false, started: true },
      { name: 'New Chat', projectId: qualifyId(NODE, 'project-1'), node: NODE }
    ])
  })
})

describe('the thread list after a change', () => {
  const received: Array<{ channel: string; data: unknown }> = []
  const lists = () => received.filter((entry) => entry.channel === 'threads:updated')
  beforeEach(() => {
    received.length = 0
    windows.push({ isDestroyed: () => false, webContents: { id: 7, send: (channel, data) => { received.push({ channel, data }) } } })
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return { thread: { id: 'made' }, threads: [{ id: 'made' }], all: [{ id: 'made' }] }
    })
  })
  afterEach(() => { request.mockReset() })

  it('is not sent again by the window process for this computer: the service already sent it', async () => {
    await invoke('threads:create', 'Fix it', undefined, { worktreeEnabled: false })
    await invoke('threads:rename', 'local-a', 'Renamed')
    await invoke('threads:pin', 'local-a', true)
    await invoke('threads:archive', 'local-a', true)
    await invoke('threads:setModel', 'local-a', { llmProvider: 'p', model: 'm' })
    await invoke('threads:reorder', undefined, ['local-a', 'local-b'])
    expect(lists()).toEqual([])
  })

  it('is sent for a change another computer answered, whose rows reach this computer only with its next list', async () => {
    await invoke('threads:create', 'Fix it', qualifyId(NODE, 'project-1'), { node: NODE })
    await invoke('threads:rename', REMOTE, 'Renamed')
    await invoke('threads:reorder', undefined, ['local-a', REMOTE])
    expect(lists().map((entry) => entry.data)).toEqual([[{ id: 'made' }], [{ id: 'made' }], [{ id: 'made' }]])
  })
})

describe('a long thread of another computer', () => {
  it('reads a page of 300 older messages (more than one turn of agent work) and a missing image, naming the thread for the router', async () => {
    await invoke('threads:loadEarlier', REMOTE, 'message-9')
    await invoke('threads:messageImage', REMOTE, 'message-3', 1)
    expect(calls).toEqual([
      { method: 'thread.messages', params: { before: 'message-9', limit: 300, threadId: REMOTE } },
      { method: 'thread.messageImage', params: { messageId: 'message-3', index: 1, threadId: REMOTE } }
    ])
  })

  it('reads a picture a reply shows by its path from that computer, piece by piece, joined whole', async () => {
    const bytes = Buffer.from('a picture of nine bytes'.slice(0, 9))
    const piece = async (method: string, params?: unknown) => {
      calls.push({ method, params })
      const { offset } = params as { offset: number }
      // Two pieces: the first five bytes, then the rest.
      const part = offset === 0 ? bytes.subarray(0, 5) : bytes.subarray(offset)
      return { mimeType: 'image/png', size: bytes.length, mtimeMs: 1, data: part.toString('base64') }
    }
    request.mockImplementationOnce(piece).mockImplementationOnce(piece)
    const picture = (await invoke('threads:replyImage', REMOTE, 'message-4', 'C:%5Cshots%5Cpage.png')) as { data: Uint8Array; mimeType: string }
    expect({ mimeType: picture.mimeType, bytes: Buffer.from(picture.data) }).toEqual({ mimeType: 'image/png', bytes })
    expect(calls.map((call) => [call.method, call.params])).toEqual([
      ['thread.replyImage', expect.objectContaining({ threadId: REMOTE, messageId: 'message-4', src: 'C:%5Cshots%5Cpage.png', offset: 0 })],
      ['thread.replyImage', expect.objectContaining({ threadId: REMOTE, offset: 5 })]
    ])
  })

  describe('a file a reply of the thread hands over, copied for a window', () => {
    const bytes = Buffer.from('report!!!')
    let binding: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      request.mockImplementation(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        const { offset, length } = params as { offset: number; length: number }
        return { mimeType: 'application/octet-stream', size: bytes.length, mtimeMs: 1, offset, data: bytes.subarray(offset, offset + length).toString('base64'), changed: true }
      })
      binding = vi.spyOn(guiMms, 'getWindowBindingForSender').mockReturnValue({ profileId: 'work', epoch: 1 } as never)
    })
    afterEach(() => binding.mockRestore())

    it('is copied from that computer by the reply and the file’s id, read from the copy with whether it changed, and the copy reused', async () => {
      const file = (await invoke('threads:handedFile', REMOTE, 'message-4', 'hf_1')) as { data: Uint8Array; changed: boolean }
      expect({ bytes: Buffer.from(file.data), changed: file.changed }).toEqual({ bytes, changed: true })
      expect(sent('thread.handedFile').map((call) => call.params)).toEqual([
        { threadId: REMOTE, messageId: 'message-4', fileId: 'hf_1', offset: 0, length: REMOTE_BOT_FILE_PAGE_BYTES }
      ])
      calls.length = 0
      // Opened again: only its first page is asked, to see it is still that version, and it still says it changed.
      const again = (await invoke('threads:handedFile', REMOTE, 'message-4', 'hf_1')) as { data: Uint8Array; changed: boolean }
      expect({ bytes: Buffer.from(again.data), changed: again.changed }).toEqual({ bytes, changed: true })
      expect(sent('thread.handedFile')).toHaveLength(1)
      await invoke('threads:handedFileStates', REMOTE, 'message-4')
      expect(sent('thread.handedFileStates').map((call) => call.params)).toEqual([{ threadId: REMOTE, messageId: 'message-4' }])
    })

    it('plays a video from its copy, and copies nothing for a file that is not a video', async () => {
      const media = (await invoke('threads:handedFileMedia', REMOTE, 'message-4', 'hf_clip', '/home/them/clip.mp4')) as { url: string; mimeType: string; size: number }
      expect(media).toMatchObject({ mimeType: 'video/mp4', size: bytes.length, changed: true })
      expect(typeof media.url).toBe('string')
      expect(sent('thread.handedFile').map((call) => call.params)).toEqual([expect.objectContaining({ fileId: 'hf_clip', offset: 0 })])
      calls.length = 0
      await expect(invoke('threads:handedFileMedia', REMOTE, 'message-4', 'hf_notes', '/home/them/notes.md')).rejects.toThrow('does not support media streaming')
      expect(sent('thread.handedFile')).toEqual([])
    })

    it('saves a file a piece at a time, from that computer, past what one piece holds', async () => {
      const large = Buffer.alloc(HANDED_FILE_SAVE_PIECE_BYTES + 5, 7)
      request.mockImplementation(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        const { offset, length } = params as { offset: number; length: number }
        return { mimeType: 'application/octet-stream', size: large.length, mtimeMs: 1, offset, data: large.subarray(offset, offset + length).toString('base64'), changed: false }
      })
      saveDialog.filePath = join(userData.path, 'saved-report.bin')
      try {
        expect(await invoke('threads:saveHandedFile', REMOTE, 'message-4', 'hf_large', 'report.bin', { size: large.length, mtimeMs: 1 })).toBe(saveDialog.filePath)
      } finally {
        saveDialog.filePath = ''
      }
      expect(readFileSync(join(userData.path, 'saved-report.bin')).equals(large)).toBe(true)
      expect(sent('thread.handedFile').map((call) => (call.params as { offset: number }).offset)).toEqual([0, HANDED_FILE_SAVE_PIECE_BYTES])
    })
  })

  describe('an attached file of the thread’s attachment folder, copied for a window', () => {
    const path = '/tmp/mousse-attachments/thread-1/89abcdef-plan.txt'
    const video = '/tmp/mousse-attachments/thread-1/0123abcd-clip.mp4'
    const bytes = Buffer.from('the plan')
    let binding: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      request.mockImplementation(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        const { offset, path: asked } = params as { offset: number; path: string }
        return { name: asked === video ? 'clip.mp4' : 'plan.txt', mime: 'text/plain', size: bytes.length, offset, mtimeMs: 7, dataB64: bytes.subarray(offset).toString('base64') }
      })
      binding = vi.spyOn(guiMms, 'getWindowBindingForSender').mockReturnValue({ profileId: 'work', epoch: 1 } as never)
    })
    afterEach(() => binding.mockRestore())

    it('is read from that computer, and nothing else is asked for it', async () => {
      const file = (await invoke('threads:attachedFile', REMOTE, path)) as { data: Uint8Array; name: string }
      expect({ bytes: Buffer.from(file.data), name: file.name }).toEqual({ bytes, name: 'plan.txt' })
      expect(sent('thread.attachedFile').map((call) => call.params)).toEqual([{ threadId: REMOTE, path, offset: 0 }])
      calls.length = 0
      // Outside the attachment folder, or a thread of this computer: refused before anything is asked.
      await expect(invoke('threads:attachedFile', REMOTE, '/home/me/secret.txt')).rejects.toMatchObject({ code: 'not_attached_file' })
      await expect(invoke('threads:attachedFile', 'thread-1', path)).rejects.toMatchObject({ code: 'not_attached_file' })
      expect(sent('thread.attachedFile')).toEqual([])
    })

    it('is not handed over once the window switched profiles during the copy', async () => {
      const bindings = [{ profileId: 'work', epoch: 1 }, { profileId: 'home', epoch: 2 }]
      binding.mockImplementation((() => bindings.shift() ?? { profileId: 'home', epoch: 2 }) as never)
      await expect(invoke('threads:attachedFile', REMOTE, path)).rejects.toMatchObject({ code: 'profile_changed' })
    })

    it('saves only the bytes the preview showed', async () => {
      const shown = (await invoke('threads:attachedFile', REMOTE, path)) as { size: number; mtimeMs: number; hash: string }
      await expect(invoke('threads:saveAttachedFile', REMOTE, path, 'plan.txt', { size: shown.size, mtimeMs: shown.mtimeMs, hash: '0'.repeat(64) }))
        .rejects.toThrow('plan.txt changed since you opened it')
    })

    it('is not streamed to a window with no profile, which would skip the stream’s profile check', async () => {
      binding.mockReturnValue(null as never)
      await expect(invoke('threads:attachedFileMedia', REMOTE, video)).rejects.toMatchObject({ code: 'window_not_bound' })
      expect(sent('thread.attachedFile')).toEqual([])
    })

    it('is not streamed once the window switched profiles during the copy', async () => {
      // Same profile, a new binding: the epoch alone tells it apart.
      const bindings = [{ profileId: 'work', epoch: 1 }, { profileId: 'work', epoch: 2 }]
      binding.mockImplementation((() => bindings.shift() ?? { profileId: 'work', epoch: 2 }) as never)
      expect(await invoke('threads:attachedFileMedia', REMOTE, video)).toBeNull()
      expect(sent('thread.attachedFile')).toHaveLength(1)
    })
  })

  it('hands the window the part that was left out of the first view', async () => {
    const broadcasts: Array<{ channel: string; data: unknown }> = []
    const { broadcastThreadSnapshot } = await import('../src/main/mms/protocolEventBridge')
    presentation.setActiveThreadId(REMOTE)
    broadcastThreadSnapshot(
      REMOTE,
      { messages: [], queue: [], earlier: { before: 'message-9', count: 40 } },
      (channel, data) => { broadcasts.push({ channel, data }) },
      presentation
    )
    expect(broadcasts.find((entry) => entry.channel === 'thread:view')?.data).toMatchObject({ threadId: REMOTE, earlier: { before: 'message-9', count: 40 } })
    broadcasts.length = 0
    broadcastThreadSnapshot(REMOTE, { messages: [], queue: [] }, (channel, data) => { broadcasts.push({ channel, data }) }, presentation)
    expect(Object.keys(broadcasts.find((entry) => entry.channel === 'thread:view')!.data as object)).not.toContain('earlier')
  })
})

describe('a call to another computer that was not confirmed', () => {
  const uncertain = (method: string) =>
    new MmsProtocolError('outcome_uncertain', 'Studio did not confirm this. It may have happened; check before trying again.', {
      node: NODE,
      name: 'Studio',
      method
    })

  it('still tells the window, and reads the thread in view again', async () => {
    presentation.setActiveThreadId(REMOTE)
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw uncertain(method)
    })
    await expect(invoke('threads:rename', REMOTE, 'New name')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    await vi.waitFor(() => expect(sent('threads.list')).toHaveLength(1))
    // The thread is held and read afresh, as when it is opened.
    expect(sent('threads.focus').map((call) => call.params)).toContainEqual({ threadId: REMOTE, focused: true })
    expect(sent('snapshot')).toEqual([{ method: 'snapshot', params: { threadId: REMOTE } }])
  })

  it('does the same for a send, which answers with an error instead of failing, and keeps its code and its request id', async () => {
    presentation.setActiveThreadId(REMOTE)
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      const error = uncertain(method)
      throw new MmsProtocolError('outcome_uncertain', error.message, error.details)
    })
    const answer = (await invoke('orchestrator:sendToThread', REMOTE, { content: 'Hello', requestId: 'req-1' })) as { requestAcknowledged?: boolean; error?: { code?: string; message?: string } }
    expect(answer.requestAcknowledged).toBe(false)
    expect(answer.error).toMatchObject({ code: 'outcome_uncertain' })
    expect(answer.error?.message).toContain('may have happened')
    // The window's request id is also the service's retry key, so sending it again cannot run it twice.
    expect(sent('orchestrator.send')[0].params).toMatchObject({ threadId: REMOTE, requestId: 'req-1', clientRequestId: 'req-1' })
    await vi.waitFor(() => expect(sent('threads.list')).toHaveLength(1))
    expect(sent('snapshot')).toEqual([{ method: 'snapshot', params: { threadId: REMOTE } }])
  })

  it('reports a send whose reply timed out as one that may have happened, so the window keeps its request id', async () => {
    presentation.setActiveThreadId('local-thread')
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw new Error('Request timeout: orchestrator.send')
    })
    const answer = (await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Long task', requestId: 'req-9', spoken: true })) as { requestAcknowledged?: boolean; error?: { code?: string } }
    expect(answer.requestAcknowledged).toBe(false)
    expect(answer.error).toMatchObject({ code: 'outcome_uncertain' })
    expect(sent('orchestrator.send')).toHaveLength(1)
    expect(sent('orchestrator.send')[0].params).toMatchObject({ requestId: 'req-9', clientRequestId: 'req-9', spoken: true })
  })

  it.each([
    {
      method: 'orchestrator.send',
      invokeSend: () => invoke('orchestrator:sendToThread', 'local-thread', { content: 'Hello', requestId: 'voice-1', spoken: true }),
      code: 'invalid_params',
      message: 'spoken is not allowed',
      idKey: 'clientRequestId',
      reply: { message: 'Accepted' },
      expected: { message: 'Accepted' }
    },
    {
      method: 'queue.enqueue',
      invokeSend: () => invoke('queue:enqueue', 'local-thread', { content: 'Hello', requestId: 'voice-1', spoken: true }),
      code: 'invalid_params',
      message: 'spoken is not allowed',
      idKey: 'requestId',
      reply: { item: { id: 'q-1', content: 'Hello' } },
      expected: { id: 'q-1', content: 'Hello' }
    },
    {
      method: 'bots.chat.send',
      invokeSend: () => invoke('platform:request', { method: 'bots.chat.send', params: { botId: 'local-bot', text: 'Hello', clientRequestId: 'voice-1', spoken: true } }),
      code: 'unknown_field',
      message: 'Unexpected field: spoken',
      idKey: 'clientRequestId',
      reply: { message: 'Accepted' },
      expected: { ok: true, value: { message: 'Accepted' } }
    }
  ])('retries $method with the same request ID when the daemon does not accept the spoken field', async ({ method, invokeSend, code, message, idKey, reply, expected }) => {
    request.mockImplementationOnce(async (calledMethod, params) => {
      calls.push({ method: calledMethod, params })
      throw new MmsProtocolError(code, message)
    }).mockImplementationOnce(async (calledMethod, params) => {
      calls.push({ method: calledMethod, params })
      return reply
    })

    await expect(invokeSend()).resolves.toMatchObject(expected)
    const [initial, fallback] = sent(method)
    expect(initial.params).toMatchObject({ [idKey]: 'voice-1', spoken: true })
    const { spoken: _spoken, ...rest } = initial.params as Record<string, unknown>
    expect(fallback.params).toEqual(rest)
  })

  it('does not retry a spoken send after a different invalid-parameters refusal', async () => {
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      throw new MmsProtocolError('invalid_params', 'The message is too long')
    })

    await expect(invoke('orchestrator:sendToThread', 'local-thread', {
      content: 'Hello', requestId: 'voice-2', spoken: true
    })).resolves.toMatchObject({ requestAcknowledged: false, error: { code: 'invalid_params' } })
    expect(sent('orchestrator.send')).toHaveLength(1)
    expect(sent('orchestrator.send')[0].params).toMatchObject({ spoken: true })
  })

  it('answers a send cut off by the app quitting as a lost connection, so the window does not give its prompt back', async () => {
    presentation.setActiveThreadId('local-thread')
    // Quitting closes this client while the send still waits for its turn; the service goes on running it.
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw new Error('Client closed')
    })
    const answer = (await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Write the report', requestId: 'req-q' })) as { requestAcknowledged?: boolean; error?: { code?: string } }
    expect(answer).not.toHaveProperty('requestAcknowledged')
    expect(answer.error).toMatchObject({ code: 'workspace_connection_lost' })
  })

  it('answers a send that was still waiting for a free slot when the app quit as not taken, so the window gives its prompt back', async () => {
    presentation.setActiveThreadId('local-thread')
    // The client fails requests it never wrote with `Not connected`.
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw new Error('Not connected')
    })
    const answer = (await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Write the report', requestId: 'req-w' })) as { requestAcknowledged?: boolean; error?: { code?: string } }
    expect(answer.requestAcknowledged).toBe(false)
    expect(answer.error?.code).not.toBe('workspace_connection_lost')
  })

  it('sends the continuation of a run a restart left uncertain as continue:<runId>, acknowledged, with its own short request id', async () => {
    presentation.setActiveThreadId('local-thread')
    const runId = 'run:thread:3f9c1a7e-5b2d-4c8e-9a10-6d4e2b7f8c01:ordinal:12'
    await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Continue where you left off.', requestId: 'req-c', continuationOfRunId: runId, acknowledgeUncertain: true })
    const params = sent('orchestrator.send')[0].params as Record<string, unknown>
    expect(params).toMatchObject({ requestId: 'req-c', clientRequestId: `continue:${runId}`, continuationOfRunId: runId, acknowledgeUncertain: true })
    // The service takes a request id of at most 64 characters; the receipt key is the one that names the run.
    expect(String(params.requestId).length).toBeLessThanOrEqual(64)
  })

  it('asks the service for an ack-only answer only when the window opts in, and returns its run as soon as it is committed', async () => {
    presentation.setActiveThreadId('local-thread')
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return { message: '', actions: [], runId: 'run:thread:manager:ordinal:3', sequence: 7, accepted: true }
    })
    const answer = (await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Every weekday at 9', await: 'ack' })) as { runId?: string; accepted?: boolean }
    expect(answer).toMatchObject({ runId: 'run:thread:manager:ordinal:3', accepted: true })
    expect(sent('orchestrator.send')[0].params).toMatchObject({ threadId: 'local-thread', content: 'Every weekday at 9', await: 'ack' })
    // Every other send still waits for its turn, as it always has.
    await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Hello' })
    expect(sent('orchestrator.send')[1].params).not.toHaveProperty('await')
    await invoke('orchestrator:sendToThread', 'local-thread', 'Plain text')
    expect(sent('orchestrator.send')[2].params).not.toHaveProperty('await')
  })

  it('sends the files a message carries to a thread of another computer, on a send and in the queue, and none to a thread here', async () => {
    presentation.setActiveThreadId('local-thread')
    const files = [{ name: 'report.pdf', data: 'JVBERi0xLjc=' }]
    await invoke('orchestrator:sendToThread', REMOTE, { content: 'The report', requestId: 'req-f', files })
    expect(sent('orchestrator.send')[0].params).toMatchObject({ threadId: REMOTE, content: 'The report', files })
    await invoke('queue:enqueue', REMOTE, { content: 'Later', requestId: 'req-g', files })
    expect(sent('queue.enqueue')[0].params).toMatchObject({ threadId: REMOTE, content: 'Later', files })
    // A thread here names its files by their paths in the text; the service would refuse the key.
    await invoke('orchestrator:sendToThread', 'local-thread', { content: 'Here', requestId: 'req-h', files })
    expect(sent('orchestrator.send')[1].params).not.toHaveProperty('files')
    await invoke('queue:enqueue', 'local-thread', { content: 'Here later', requestId: 'req-i', files })
    expect(sent('queue.enqueue')[1].params).not.toHaveProperty('files')
  })

  it('leaves a thread of another computer, or of this one, that is not in view alone', async () => {
    presentation.setActiveThreadId('local-thread')
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw uncertain(method)
    })
    await expect(invoke('threads:rename', OTHER_REMOTE, 'New name')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    await new Promise((done) => setTimeout(done, 20))
    expect(calls.map((call) => call.method)).toEqual(['threads.rename'])
  })

  it('does not read anything again for a refusal, which is a decided answer', async () => {
    presentation.setActiveThreadId(REMOTE)
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      throw new MmsProtocolError('computer_offline', 'Studio is offline.', { node: NODE, name: 'Studio' })
    })
    // The refusal reaches the window with its code and the computer it names.
    await expect(invoke('threads:rename', REMOTE, 'New name')).rejects.toEqual({
      name: 'AppError',
      code: 'computer_offline',
      message: 'Studio is offline.',
      details: { node: NODE, name: 'Studio' }
    })
    await new Promise((done) => setTimeout(done, 20))
    expect(calls.map((call) => call.method)).toEqual(['threads.rename'])
  })
})

describe('editing a queued message', () => {
  it('sends the new text for the item, naming the thread for the router, and answers the saved item', async () => {
    const saved = { id: 'q1', threadId: REMOTE, content: 'Fix the tests first' }
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return { item: saved, items: [saved] }
    })
    await expect(invoke('queue:edit', REMOTE, 'q1', 'Fix the tests first')).resolves.toEqual({ item: saved })
    expect(sent('queue.edit')).toEqual([{ method: 'queue.edit', params: { threadId: REMOTE, itemId: 'q1', content: 'Fix the tests first' } }])
  })

  /** The daemon's answers, in turn, to the calls the handler makes. */
  const answer = (...replies: Array<(method: string) => unknown>) => {
    for (const reply of replies) {
      request.mockImplementationOnce(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        return reply(method)
      })
    }
  }
  const listing = (content: string, revision = 'rev-1') => () => ({ items: [{ id: 'q1', threadId: REMOTE, content }], revision })

  it('saves over the text the edit started from, naming the revision it read so nothing changes in between', async () => {
    const saved = { id: 'q1', threadId: REMOTE, content: 'Fix the tests first' }
    answer(listing('Fix the tests'), () => ({ item: saved, items: [saved] }))
    await expect(invoke('queue:edit', REMOTE, 'q1', 'Fix the tests first', 'Fix the tests')).resolves.toEqual({ item: saved })
    expect(calls).toEqual([
      { method: 'queue.list', params: { threadId: REMOTE } },
      { method: 'queue.edit', params: { threadId: REMOTE, itemId: 'q1', content: 'Fix the tests first', expectedRevision: 'rev-1' } }
    ])
  })

  it('saves nothing when the text changed since the edit started, and answers the message as it is now', async () => {
    answer(listing('Deploy instead'))
    await expect(invoke('queue:edit', REMOTE, 'q1', 'Fix the tests first', 'Fix the tests'))
      .resolves.toEqual({ item: { id: 'q1', threadId: REMOTE, content: 'Deploy instead' }, changed: true })
    expect(sent('queue.edit')).toEqual([])
  })

  it('reads again when another message of the queue changed between the read and the edit', async () => {
    const saved = { id: 'q1', threadId: REMOTE, content: 'Fix the tests first' }
    answer(
      listing('Fix the tests', 'rev-1'),
      () => { throw new MmsProtocolError('revision_mismatch', 'The queue changed since you read it; read it again before changing it.') },
      listing('Fix the tests', 'rev-2'),
      () => ({ item: saved, items: [saved] })
    )
    await expect(invoke('queue:edit', REMOTE, 'q1', 'Fix the tests first', 'Fix the tests')).resolves.toEqual({ item: saved })
    expect(sent('queue.edit').map((call) => (call.params as { expectedRevision?: string }).expectedRevision)).toEqual(['rev-1', 'rev-2'])
  })
})

describe("a new chat's settings on another computer (threads:applySettings)", () => {
  const model = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  /** Answers the conditional sets in order from `answers`, and `threads.get` with the thread as it now is. */
  function owner(answers: Array<(params: { ifRevision?: number }) => unknown>, now: unknown = { id: REMOTE, permissionMode: 'ask', settingsRevision: 7 }) {
    const queue = [...answers]
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      if (method === 'threads.get') return { thread: now }
      return queue.shift()!(params as { ifRevision?: number })
    })
  }

  it('sets the model and then the mode, each on the revision the last one returned', async () => {
    owner([
      () => ({ thread: { id: REMOTE, settingsRevision: 1 } }),
      () => ({ thread: { id: REMOTE, permissionMode: 'ask', settingsRevision: 2 } })
    ])
    expect(await invoke('threads:applySettings', REMOTE, { model, permissionMode: 'ask' }, 0)).toEqual({ ok: true, thread: { id: REMOTE, permissionMode: 'ask', settingsRevision: 2 } })
    expect(sent('threads.setModel').map((call) => call.params)).toEqual([{ threadId: REMOTE, model, ifRevision: 0 }])
    expect(sent('threads.setPermissionMode').map((call) => call.params)).toEqual([{ threadId: REMOTE, mode: 'ask', ifRevision: 1 }])
  })

  it('race: a mode set elsewhere during the model set refuses the mode, and answers with the thread as it now is', async () => {
    owner([
      () => ({ thread: { id: REMOTE, settingsRevision: 1 } }),
      () => { throw new MmsProtocolError('thread_settings_changed', "This thread's model or permissions changed since it was read.") }
    ])
    expect(await invoke('threads:applySettings', REMOTE, { model, permissionMode: 'full' }, 0)).toEqual({
      ok: false,
      code: 'thread_settings_changed',
      message: "This thread's model or permissions changed since it was read.",
      thread: { id: REMOTE, permissionMode: 'ask', settingsRevision: 7 }
    })
  })

  it('an older computer is refused before anything is set there, and so is one that answers without a revision', async () => {
    owner([() => { throw new MmsProtocolError('computer_outdated', 'Update Mousse on Studio to do this.') }])
    expect(await invoke('threads:applySettings', REMOTE, { permissionMode: 'ask' }, 0)).toMatchObject({ ok: false, code: 'computer_outdated' })
    owner([() => ({ thread: { id: REMOTE } })])
    expect(await invoke('threads:applySettings', REMOTE, { model, permissionMode: 'ask' }, 0)).toMatchObject({ ok: false, code: 'computer_outdated' })
    // The mode was never sent after the answer without a revision.
    expect(sent('threads.setPermissionMode')).toHaveLength(1)
  })
})

describe('a window leaving a deleted thread', () => {
  it('reads a thread the service no longer has as null, and one whose delete is under way as an error', async () => {
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('thread_not_found', 'Thread not found', { threadId: 'gone' }) })
    await expect(invoke('threads:get', 'gone')).resolves.toBeNull()
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('thread_not_found', 'Thread not found', { threadId: 'trashed', deleting: true }) })
    await expect(invoke('threads:get', 'trashed')).rejects.toThrow('Thread not found')
    request.mockImplementationOnce(async () => { throw new Error('MMS client not connected') })
    await expect(invoke('threads:get', 'unknown')).rejects.toThrow('not connected')
  })

  it('reads a thread another computer no longer has as null, and one on a computer it cannot ask as an error', async () => {
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('thread_not_found', 'Thread not found', { threadId: REMOTE }) })
    await expect(invoke('threads:get', REMOTE)).resolves.toBeNull()
    expect(request).toHaveBeenLastCalledWith('threads.get', { threadId: REMOTE })
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('computer_offline', 'Studio is offline.') })
    await expect(invoke('threads:get', REMOTE)).rejects.toThrow('offline')
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('computer_forbidden', "Studio hasn't connected this computer.", { reason: 'not_connected' }) })
    await expect(invoke('threads:get', REMOTE)).rejects.toThrow('connected')
  })

  it('gives every window that asks at once the same new chat', async () => {
    let made = 0
    request.mockImplementation(async (method: string) => {
      if (method === 'threads.create') return { thread: { id: `new-${++made}`, name: 'New Chat' } }
      return {}
    })
    const [first, second] = await Promise.all([invoke('threads:newChatAfterDelete'), invoke('threads:newChatAfterDelete')])
    expect(first).toEqual({ id: 'new-1', name: 'New Chat' })
    expect(second).toBe(first)
    expect(made).toBe(1)
  })
})

it('connects to a service without git.heads and uses its existing workspace and Git reads', async () => {
  request.mockReset()
  const hello = { protocolVersion: MMS_PROTOCOL_VERSION }
  legacyClient = {
    connect: async () => hello,
    request: async () => ({ ...hello, methods: GUI_REQUIRED_METHODS.filter((method) => String(method) !== 'git.heads') })
  } as unknown as LocalMmsClient
  await connectGuiClient(legacyClient, '/isolated')
  expect(await invoke('git:heads', { threadIds: ['t1'], projectIds: ['p1'], attempt: 4 })).toMatchObject({
    legacy: true,
    projects: { p1: { branch: 'project-main' } },
    threads: { t1: { branch: 'live-branch', folder: '/remote/worktree' } }
  })
  await invoke('git:status', { projectId: 'p1', workspaceThreadId: 't1', workspaceGeneration: 2, attempt: 5 })
  expect(calls).toEqual([
    { method: 'git.status', params: { projectId: 'p1' } },
    { method: 'workspace.getStatus', params: { threadId: 't1' } },
    { method: 'git.status', params: { threadId: 't1' } }
  ])
})

it('routes a remote workspace and a Git read to the same qualified thread', async () => {
  request.mockReset()
  // The Files panel of a thread on another computer takes its folder from this lookup: that computer refuses files.root.
  expect(await invoke('workspace:getStatus', REMOTE)).toMatchObject({ execution: { projectPath: '/remote/worktree' } })
  await invoke('git:status', { projectId: qualifyId(NODE, 'project'), workspaceThreadId: REMOTE, workspaceGeneration: 2, attempt: 5 })
  expect(calls).toEqual([
    { method: 'workspace.getStatus', params: { threadId: REMOTE } },
    { method: 'git.status', params: { threadId: REMOTE, workspaceGeneration: 2, attempt: 5 } }
  ])
})

it('selects a cold admitted thread through sidebar IPC while the transcript and setup are pending', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mousse-starting-selection-'))
  vi.stubEnv('MOUSSE_HOME', home)
  const d = phase6Daemon(home, [piAdapter(() => 'Done')])
  let finishSetup!: () => void
  let finishRead!: () => void
  const setup = new Promise<'stopped'>((resolve) => { finishSetup = () => resolve('stopped') })
  const reading = new Promise<void>((resolve) => { finishRead = resolve })
  const previous = useAppStore.getState()
  const previousBridge = window.mousse
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let selecting: Promise<unknown> | undefined
  try {
    const cold = d.store.createThread('Cold', undefined)
    d.orch.setThreadModelOverride(cold.id, PI)
    const warm = { ...cold, id: 'warm-thread', startedAt: cold.createdAt }
    useAppStore.setState({
      activeThreadId: warm.id, threads: [warm, { ...cold, startedAt: cold.createdAt }], turnStates: {}, messages: [],
      threadsSidebarView: 'threads', sidebarMode: 'projects'
    })
    d.orch.on('turn-state', (state: TurnState) => useAppStore.getState().setTurnState(state))
    vi.spyOn(d.orch, 'waitForThreadFolders').mockReturnValueOnce(setup)
    const result = await d.orch.send('First', false, { source: 'gui', threadId: cold.id, clientRequestId: 'first', awaitMode: 'ack' })
    expect(useAppStore.getState().turnStates[cold.id]).toMatchObject({ phase: 'queued', turnId: result.runId })
    expect(useAppStore.getState().turnStates[cold.id]?.step).toBeUndefined()

    let entered!: (threadId: string) => void
    const requested = new Promise<string>((resolve) => { entered = resolve })
    snapshotThread.mockImplementationOnce(async (threadId) => {
      entered(threadId)
      await reading
      return { messages: [], queue: [], claimed: [], activeTurn: { active: false, running: true }, connectionFailed: false }
    })
    Object.defineProperty(window, 'mousse', { configurable: true, writable: true, value: {
      platform: 'win32',
      threads: { select: (id: string) => { selecting = invoke('threads:select', id); return selecting } }
    } })
    await act(async () => root.render(createElement(ThreadsSidebar)))
    const coldRow = host.querySelector<HTMLButtonElement>(`button[data-thread-id="${cold.id}"]`)
    expect(coldRow?.textContent).toContain('Cold')
    await act(async () => coldRow!.click())
    expect(await requested).toBe(cold.id)
    expect(presentation.getActiveThreadId()).toBe(cold.id)
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: cold.id, openingThreadId: null, transcriptPending: true })

    const sendThroughDaemon = async (method: string, params?: unknown) => {
      calls.push({ method, params })
      return dispatchMethod({
        mms: { orchestrator: d.orch, threads: d.store, runEngine: d.engine },
        globalSequence: () => 0,
        connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
      } as unknown as HandlerContext, method, params)
    }
    request.mockImplementationOnce(sendThroughDaemon)
    const followUp = await invoke('orchestrator:sendToThread', cold.id, {
      content: 'Follow-up', requestId: 'steer', steer: true, steerRunId: result.runId
    })
    expect(sent('orchestrator.send')[0]?.params).toMatchObject({
      threadId: cold.id, content: 'Follow-up', clientRequestId: 'steer', steer: true, steerRunId: result.runId
    })
    expect(followUp).toMatchObject({ queueItem: { content: 'Follow-up', sendsNext: true, steerOnStart: { runId: result.runId } } })
    for (const [threadId, accepted] of [[cold.id, true], [warm.id, false]] as const) {
      request.mockImplementationOnce(sendThroughDaemon)
      await expect(invoke('platform:request', {
        method: 'orchestrator.sendAccepted', params: { threadId, clientRequestId: 'steer' }
      })).resolves.toEqual({ ok: true, value: { accepted } })
    }
    await act(async () => { await d.orch.stopThread(cold.id, 'user') })

    await act(async () => { finishRead(); await selecting })
  } finally {
    finishSetup()
    finishRead()
    act(() => root.unmount())
    host.remove()
    window.mousse = previousBridge
    await d.shutdown()
    useAppStore.setState(previous)
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 30_000)

describe('a checkout switch the service refuses', () => {
  it('answers with its code, which a thrown error would lose on its way to the window, so the send makes a new thread', async () => {
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('worktree_locked', 'Worktree mode is locked once a workspace is provisioned.') })
    await expect(invoke('threads:setWorktreeEnabled', 'thread-1', true, true)).resolves.toMatchObject({ ok: false, code: 'worktree_locked' })
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('thread_not_found', 'Thread not found') })
    await expect(invoke('threads:setWorktreeEnabled', 'thread-1', true)).rejects.toMatchObject({ code: 'thread_not_found' })
  })
})

describe('an Archive the service refuses because the thread still runs something', () => {
  it('answers with what still runs, which a thrown error would lose on its way to the window; Stop and archive sends force', async () => {
    const blockers = [{ kind: 'command', label: 'npm run dev' }]
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('thread_busy', 'Not archived: npm run dev is still running', { threadId: 'thread-1', blockers }) })
    await expect(invoke('threads:archive', 'thread-1', true)).resolves.toEqual({ ok: false, code: 'thread_busy', message: 'Not archived: npm run dev is still running', blockers })
    expect(request).toHaveBeenLastCalledWith('threads.archive', { threadId: 'thread-1', archived: true })
    await invoke('threads:archive', 'thread-1', true, { force: true })
    expect(request).toHaveBeenLastCalledWith('threads.archive', { threadId: 'thread-1', archived: true, force: true })
  })
})

describe('Settings → Providers of another computer', () => {
  it("sends the page's call to the chosen computer and answers with the value this computer's own call answers", async () => {
    const reply = await invoke('providers:remote', NODE, 'providers.instances.setSecret', { instanceId: 'pi:openai', value: 'sk-typed-here' })
    expect(reply).toEqual({ instanceId: 'pi:openai' })
    expect(calls).toEqual([{ method: 'providers.instances.setSecret', params: { instanceId: 'pi:openai', value: 'sk-typed-here', node: NODE } }])
  })

  it("sends no other call there: a provider's own settings file, moving an entry, usage, or a call without a computer", async () => {
    for (const method of ['providers.instances.vendorSettings', 'providers.instances.setVendorSetting', 'providers.instances.move', 'providers.getUsage', 'threads.list'])
      await expect(invoke('providers:remote', NODE, method, { instanceId: 'claude' })).rejects.toThrow()
    await expect(invoke('providers:remote', '', 'providers.instances.setEnabled', { instanceId: 'claude', enabled: true })).rejects.toThrow()
    expect(calls).toEqual([])
  })
})

describe('steering a thread on another computer', () => {
  it('routes a registered GUI steer through ThreadRouter to the owner as a person', async () => {
    const SELF_NODE = 'nod_9876543210abcdefghjkmnpqrs'
    const ownerSteer = vi.fn(() => ({ steered: true, queued: false }))
    const ownerUnarchive = vi.fn(async () => undefined)
    const peerCall = vi.fn(async (_node: string, method: string, params: Record<string, unknown>) =>
      dispatchMethod({
        mms: {
          orchestrator: { steerThreadOrEnqueueExternal: ownerSteer, unarchiveOnSend: ownerUnarchive },
          threads: { getThread: () => undefined }
        },
        globalSequence: () => 0,
        connection: {
          id: `bridge:${SELF_NODE}`,
          clientType: 'bridge',
          capabilities: new Set(),
          bridgeCaller: { node: SELF_NODE, user: 'usr_1' }
        }
      } as unknown as HandlerContext, method, params)
    )
    const router = new ThreadRouter({
      services: {} as never,
      net: { runtime: () => ({ identity: { self: () => ({ node: SELF_NODE }) } }) } as never,
      peers: { client: () => ({} as never), computers: () => [], online: () => true, name: () => 'Mac mini' },
      enabled: () => true,
      hub: {} as never,
      signal: new AbortController().signal,
      client: { call: peerCall } as never
    })
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      const routed = await router.dispatch({
        mms: {} as never,
        globalSequence: () => 0,
        connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
      } as unknown as HandlerContext, method, params)
      return routed?.result
    })

    await expect(invoke('orchestrator:steer', 'Check the Mac side too', REMOTE)).resolves.toBe(true)
    expect(peerCall).toHaveBeenCalledWith(NODE, 'orchestrator.steer', { threadId: 'thread-1', text: 'Check the Mac side too' }, expect.any(Object))
    expect(ownerSteer).toHaveBeenCalledWith('thread-1', 'Check the Mac side too', expect.objectContaining({
      source: 'gui',
      sentFrom: { node: SELF_NODE }
    }))
  })

  /** The next request goes through this computer's router to the thread's computer, which `owner` answers for. */
  function sendThroughRouter(owner: (method: string, params: Record<string, unknown>) => unknown) {
    const SELF_NODE = 'nod_9876543210abcdefghjkmnpqrs'
    const peerCall = vi.fn(async (_node: string, method: string, params: Record<string, unknown>) => owner(method, params))
    const router = new ThreadRouter({
      services: {} as never,
      net: { runtime: () => ({ identity: { self: () => ({ node: SELF_NODE }) } }) } as never,
      peers: { client: () => ({} as never), computers: () => [], online: () => true, name: () => 'Mac mini' },
      enabled: () => true,
      hub: {} as never,
      signal: new AbortController().signal,
      client: { call: peerCall } as never
    })
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      const routed = await router.dispatch({
        mms: {} as never,
        globalSequence: () => 0,
        connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
      } as unknown as HandlerContext, method, params)
      return routed?.result
    })
    return peerCall
  }
  const picture = { name: 'shot.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }

  it('sends a Steer with a picture, and a voice chat message, to the owner with the message', async () => {
    const peerCall = sendThroughRouter(() => ({ accepted: true, steerApplied: true, runId: 'run-1' }))
    await invoke('orchestrator:sendToThread', REMOTE, { content: 'Look at this', requestId: 'req-s', images: [picture], steer: true, steerRunId: 'run-1', spoken: true })
    expect(peerCall).toHaveBeenCalledTimes(1)
    expect(peerCall).toHaveBeenCalledWith(NODE, 'orchestrator.send', expect.objectContaining({
      threadId: 'thread-1', content: 'Look at this', images: [picture], steer: true, steerRunId: 'run-1', spoken: true
    }), expect.any(Object))
  })

  it('distinguishes definite steer refusals from uncertain transport failures across IPC', async () => {
    request.mockImplementationOnce(async () => { throw new MmsProtocolError('computer_offline', 'Mac mini is offline.') })
    await expect(invoke('orchestrator:steer', 'Check again', REMOTE)).resolves.toEqual({
      refused: true,
      code: 'computer_offline',
      message: 'Mac mini is offline.'
    })

    request.mockImplementationOnce(async () => { throw new MmsProtocolError('invalid_params', 'Bad steer payload.') })
    await expect(invoke('orchestrator:steer', 'Check again', REMOTE)).resolves.toEqual({
      refused: true,
      code: 'invalid_params',
      message: 'Bad steer payload.'
    })

    request.mockImplementationOnce(async () => { throw new MmsProtocolError('outcome_uncertain', 'Mac mini did not confirm this.') })
    await expect(invoke('orchestrator:steer', 'Check again', REMOTE)).resolves.toBe('uncertain')

    request.mockImplementationOnce(async () => { throw new Error('Request timeout: orchestrator.steer') })
    await expect(invoke('orchestrator:steer', 'Check again', REMOTE)).resolves.toBe('uncertain')

    request.mockImplementationOnce(async () => { throw new Error('Connection closed') })
    await expect(invoke('orchestrator:steer', 'Check again', REMOTE)).resolves.toBe('uncertain')
  })
})

describe('the Files tab of a thread on another computer', () => {
  const SELF_NODE = 'nod_9876543210abcdefghjkmnpqrs'
  /** The next request goes through this computer's router; `owner` answers for the thread's computer. */
  function nextThroughRouter(owner: (method: string, params: Record<string, unknown>) => unknown) {
    const peerCall = vi.fn(async (_node: string, method: string, params: Record<string, unknown>) => owner(method, params))
    const router = new ThreadRouter({
      services: {} as never,
      net: { runtime: () => ({ identity: { self: () => ({ node: SELF_NODE }) } }) } as never,
      peers: { client: () => ({} as never), computers: () => [], online: () => true, name: () => 'Mac mini' },
      enabled: () => true,
      hub: {} as never,
      signal: new AbortController().signal,
      client: { call: peerCall } as never
    })
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      const routed = await router.dispatch({
        mms: {} as never,
        globalSequence: () => 0,
        connection: { id: 'gui-1', clientType: 'gui', capabilities: new Set() }
      } as unknown as HandlerContext, method, params)
      return routed?.result
    })
    return peerCall
  }

  it('opens a file by the thread and its path only, which that computer takes', async () => {
    const peerCall = nextThroughRouter(() => ({ content: 'remote text' }))
    // The editor's first read, as `readFileInWorkspace` sends it before any folder is known.
    await expect(invoke('fs:readFile', 'src/app.ts', undefined, REMOTE, undefined, { expectedRoot: undefined })).resolves.toEqual({ content: 'remote text' })
    expect(sent('files.read').map((call) => call.params)).toEqual([{ threadId: REMOTE, path: 'src/app.ts' }])
    expect(peerCall).toHaveBeenCalledWith(NODE, 'files.read', { threadId: 'thread-1', path: 'src/app.ts' }, expect.any(Object))
  })

  it('saves through files.save, and the text reaches that computer exactly as written', async () => {
    const peerCall = nextThroughRouter((_method, params) => ({ path: params.path }))
    // A file can hold what a message would carry: thread references are written as they are, not renamed for that computer.
    const text = `notes\n[Mousse references data="${encodeURIComponent(JSON.stringify([{ id: 'r', kind: 'thread', title: 'T', threadId: 'local-1' }]))}"]\n  Thread ID: local-1\n[/Mousse references]\n`
    await invoke('fs:writeFile', 'src/notes.md', text, undefined, REMOTE)
    expect(sent('files.writeDirect')).toEqual([])
    expect(sent('files.write')).toEqual([])
    expect(sent('files.save').map((call) => call.params)).toEqual([{ threadId: REMOTE, path: 'src/notes.md', content: text }])
    expect(peerCall).toHaveBeenCalledWith(NODE, 'files.save', { threadId: 'thread-1', path: 'src/notes.md', content: text }, expect.any(Object))
  })

  it('sends the saves of tabs saved together one at a time, so a large one never meets another there', async () => {
    let finishFirst!: () => void
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      await new Promise<void>((resolve) => { finishFirst = resolve })
      return { path: 'a.txt' }
    })
    const first = invoke('fs:writeFile', 'a.txt', 'first', undefined, REMOTE)
    const second = invoke('fs:writeFile', 'b.txt', 'second', undefined, OTHER_REMOTE)
    await vi.waitFor(() => expect(sent('files.save')).toHaveLength(1))
    // A thread of this computer is not held up by them.
    await invoke('fs:writeFile', 'local.txt', 'mine', undefined, 'local-thread', undefined, '/work')
    expect(sent('files.writeDirect')).toHaveLength(1)
    expect(sent('files.save').map((call) => (call.params as { path: string }).path)).toEqual(['a.txt'])
    finishFirst()
    await first
    await second
    expect(sent('files.save').map((call) => (call.params as { path: string }).path)).toEqual(['a.txt', 'b.txt'])
  })

  it('still sends the next save when the one before it failed', async () => {
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      throw new Error('Mac mini is offline.')
    })
    await expect(invoke('fs:writeFile', 'a.txt', 'first', undefined, REMOTE)).rejects.toThrow('Mac mini is offline.')
    await invoke('fs:writeFile', 'a.txt', 'again', undefined, REMOTE)
    expect(sent('files.save').map((call) => (call.params as { content: string }).content)).toEqual(['first', 'again'])
  })

  it("says a save too large for one request is not written, before sending it", async () => {
    await expect(invoke('fs:writeFile', 'big.txt', 'a'.repeat(5 * 1024 * 1024), undefined, REMOTE)).rejects.toThrow(/too large to save.*Nothing was written/)
    expect(calls).toEqual([])
  })

  it("leaves a thread of this computer bound to the folder it opened, saving with files.writeDirect", async () => {
    request.mockImplementationOnce(async (method, params) => {
      calls.push({ method, params })
      return { content: 'local text', workspaceRoot: '/work' }
    })
    await expect(invoke('fs:readFile', 'notes.txt', undefined, 'local-thread', undefined, { expectedRoot: '/work' })).resolves.toMatchObject({ content: 'local text', workspaceRoot: '/work' })
    await invoke('fs:writeFile', 'notes.txt', 'changed', undefined, 'local-thread', undefined, '/work')
    expect(sent('files.read')[0].params).toMatchObject({ threadId: 'local-thread', path: 'notes.txt', bindRoot: true, expectedRoot: '/work' })
    expect(sent('files.writeDirect')[0].params).toMatchObject({ threadId: 'local-thread', path: 'notes.txt', content: 'changed', expectedRoot: '/work' })
    expect(sent('files.save')).toEqual([])
  })
})

describe('a video streamed over mousse-media', () => {
  // The window's own connection reads the profile it is bound to; main's own connection reads the default profile.
  const work = Buffer.from('the work profile video')
  const base = Buffer.from('THE DEFAULT PROFILE!!!')
  const asWindow = new AsyncLocalStorage<number>()
  let binding: ReturnType<typeof vi.spyOn>
  const opened: Array<ReturnType<typeof windowOf>> = []
  const windowOf = (id: number) => {
    let destroyed = false
    const sender = Object.assign(new EventEmitter(), { id, isDestroyed: () => destroyed, destroy: () => { destroyed = true; sender.emit('destroyed') } })
    opened.push(sender)
    return sender
  }
  const open = (sender: { id: number }, path = 'clip.mp4'): Promise<{ url: string }> =>
    Promise.resolve(handlers.get('fs:openMediaUrl')!({ sender }, path, 'project-1')).then(ipcResult) as Promise<{ url: string }>
  const play = (url: string, method = 'GET') => mediaProtocol.handle!(new Request(url, { method }))
  const reads = () => sent('files.readAsset').length
  beforeEach(() => {
    vi.spyOn(guiMms, 'runWithSender').mockImplementation(((sender: { id: number }, run: () => unknown) => asWindow.run(sender.id, run)) as never)
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      const file = asWindow.getStore() === undefined ? base : work
      const { offset, length } = params as { offset: number; length: number }
      return { mimeType: 'video/mp4', size: file.length, mtimeMs: 5, data: file.subarray(offset, offset + length).toString('base64') }
    })
    binding = vi.spyOn(guiMms, 'getWindowBindingForSender').mockReturnValue({ profileId: 'work', epoch: 1 } as never)
  })
  afterEach(() => { for (const sender of opened.splice(0)) sender.destroy() })

  // A bot chat's small player streams sounds the same way; any other file is refused.
  it('streams a sound as it streams a video, and refuses a file that is neither', async () => {
    request.mockImplementation(async (method: string, params?: unknown) => {
      calls.push({ method, params })
      const { path } = params as { path: string }
      return { mimeType: path.endsWith('.mp3') ? 'audio/mpeg' : 'application/pdf', size: work.length, mtimeMs: 5, data: work.subarray(0, 1).toString('base64') }
    })
    const sender = windowOf(105)
    await expect(open(sender, 'memo.mp3')).resolves.toMatchObject({ url: expect.stringMatching(/^mousse-media:/) })
    await expect(open(sender, 'report.pdf')).rejects.toThrow('This file type does not support media streaming')
  })

  it('plays the bytes of the profile the window is bound to, while the window stays on that profile', async () => {
    const { url } = await open(windowOf(101))
    const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer())
    expect(await bytesOf(await play(url))).toEqual(work)
    // A new binding of the same profile (a reopened connection, or switching away and back) keeps it playing.
    binding.mockReturnValue({ profileId: 'work', epoch: 2 } as never)
    expect(await bytesOf(await play(url))).toEqual(work)
    // A piece that comes back after the window switched to another profile is not handed over.
    let answer: (() => void) | undefined
    const answered = request.getMockImplementation()!
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      await new Promise<void>((resolve) => { answer = resolve })
      return answered(method, params)
    })
    const body = bytesOf(await play(url))
    await vi.waitFor(() => expect(answer).toBeDefined())
    binding.mockReturnValue({ profileId: 'home', epoch: 3 } as never)
    answer!()
    await expect(body).rejects.toThrow()
  })

  it('pushes no playing video out for a window that closed while its own was opening', async () => {
    const watching = windowOf(102)
    const { url: first } = await open(watching)
    for (let index = 1; index < 64; index++) await open(watching)
    const leaving = windowOf(103)
    let answer: (() => void) | undefined
    const answered = request.getMockImplementation()!
    request.mockImplementationOnce(async (method: string, params?: unknown) => {
      await new Promise<void>((resolve) => { answer = resolve })
      return answered(method, params)
    })
    const opening = open(leaving)
    await vi.waitFor(() => expect(answer).toBeDefined())
    leaving.destroy()
    answer!()
    await expect(opening).rejects.toMatchObject({ code: 'media_caller_gone' })
    expect((await play(first, 'HEAD')).status).toBe(200)
  })
})
