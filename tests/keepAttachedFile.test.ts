/**
 * A file picked or dropped into a thread's composer from outside the thread's folder is named in the message by a copy
 * kept in the thread's attachment folder (`<temp>/mousse-attachments/<thread>/`), which the thread's other devices can
 * read (`readThreadFilePage`). Every other file keeps its own path, and a failed copy never stops the message.
 *
 * Inputs, as the rows below: where the file is (outside the thread's folder, inside it, already in the attachment
 * folder, a chat with no folder), its size (at and over what other devices read), what it is (a file, a folder,
 * missing), the thread (made, not made yet, another computer's, a name that leaves the folder, unknown), and a copy
 * that fails. Then the two hops a send goes through: the preload's `threads.attachmentPath` and main's
 * `attachments:keep` handler.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  temp: { path: '' },
  invoke: vi.fn(),
  expose: vi.fn(),
  pathOf: vi.fn((_file: unknown) => '')
}))

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { electron.handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  ipcRenderer: { invoke: electron.invoke, on: () => undefined, send: () => undefined, removeListener: () => undefined },
  contextBridge: { exposeInMainWorld: electron.expose },
  webFrame: {},
  webUtils: { getPathForFile: electron.pathOf },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  app: { getPath: (name: string) => (name === 'temp' ? electron.temp.path : ''), getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { discardKeptFile, keepAttachedFile, type KeepAttachedFileDeps } from '../src/main/ipc/botAttachments'
import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { readThreadFilePage } from '../src/mms/bridge/routed/threadFiles'
import { REMOTE_BOT_FILE_BYTES } from '../src/shared/bots/personal/remoteFiles'
import { ipcResult } from '../src/shared/ipcFailure'
import type { MousseAPI } from '../src/preload'

let base: string
let temp: string
let project: string
let outside: string
const kept = (thread = 't-1') => join(temp, 'mousse-attachments', thread)
const keptFiles = (thread = 't-1') => {
  try {
    return readdirSync(kept(thread))
  } catch {
    return []
  }
}
const write = (path: string, content: string | Buffer = 'clip'): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}
const deps = (workspace: KeepAttachedFileDeps['workspace'] = async () => project): KeepAttachedFileDeps => ({ temp, workspace })

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'keep-attached-'))
  temp = join(base, 'temp')
  project = join(base, 'project')
  outside = join(base, 'Recordings')
  mkdirSync(temp)
  mkdirSync(project)
  mkdirSync(outside)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('keepAttachedFile', () => {
  it('copies a file from outside the thread folder into its attachment folder, readable there by another device', async () => {
    const source = write(join(outside, 'Recording 2026-12-05.mp4'), Buffer.from([0, 0, 0, 24, 1, 2, 3]))
    const path = await keepAttachedFile(deps(), 't-1', source)
    expect(dirname(path)).toBe(kept())
    expect(basename(path)).toMatch(/^[0-9a-f]{8}-Recording 2026-12-05\.mp4$/)
    expect(readFileSync(path)).toEqual(readFileSync(source))
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    // The original is left where it was.
    expect(readFileSync(source)).toEqual(Buffer.from([0, 0, 0, 24, 1, 2, 3]))
    // What other devices read: the thread's attachment folder, by the path the message names.
    const page = await readThreadFilePage('t-1', path, 0, join(temp, 'mousse-attachments'))
    expect(page.name).toBe('Recording 2026-12-05.mp4')
  })

  it("copies a file of exactly the size other devices read, and copies for a chat that has no folder of its own", async () => {
    const limit = write(join(outside, 'limit.mp4'))
    truncateSync(limit, REMOTE_BOT_FILE_BYTES)
    expect(dirname(await keepAttachedFile(deps(), 't-1', limit))).toBe(kept())
    const anywhere = write(join(project, 'notes.txt'))
    expect(dirname(await keepAttachedFile(deps(async () => undefined), 't-2', anywhere))).toBe(kept('t-2'))
  })

  it.each([
    ['a file in the thread folder', async () => ({ path: write(join(project, 'src', 'a.ts')), thread: 't-1' as unknown })],
    ['a file larger than other devices read', async () => {
      const path = write(join(outside, 'long.mp4'))
      truncateSync(path, REMOTE_BOT_FILE_BYTES + 1)
      return { path, thread: 't-1' as unknown }
    }],
    ['a file already in the attachment folder', async () => ({ path: write(join(kept(), '1a2b3c4d-pasted.txt')), thread: 't-1' as unknown })],
    ['a folder', async () => ({ path: outside, thread: 't-1' as unknown })],
    ['a file that is gone', async () => ({ path: join(outside, 'gone.mp4'), thread: 't-1' as unknown })],
    ['a thread not made yet', async () => ({ path: write(join(outside, 'a.mp4')), thread: null as unknown })],
    ["another computer's thread", async () => ({ path: write(join(outside, 'a.mp4')), thread: 'node_1:t-1' as unknown })],
    ['a thread name that leaves the folder', async () => ({ path: write(join(outside, 'a.mp4')), thread: '../t-1' as unknown })]
  ])('keeps the own path of %s', async (_label, given) => {
    const { path, thread } = await given()
    const before = keptFiles()
    expect(await keepAttachedFile(deps(), thread, path)).toBe(path)
    expect(keptFiles()).toEqual(before)
    expect(readdirSync(join(temp)).filter((name) => name !== 'mousse-attachments')).toEqual([])
  })

  it('keeps the own path when the thread is unknown or the copy fails, so the message still goes', async () => {
    const source = write(join(outside, 'a.mp4'))
    expect(await keepAttachedFile(deps(async () => { throw new Error('Thread not found') }), 't-1', source)).toBe(source)
    expect(keptFiles()).toEqual([])
    // A file where the attachment folder goes: nothing can be written there.
    write(join(temp, 'mousse-attachments'), 'not a folder')
    expect(await keepAttachedFile(deps(), 't-1', source)).toBe(source)
    rmSync(join(temp, 'mousse-attachments'))
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(source, 0o000)
      expect(await keepAttachedFile(deps(), 't-1', source)).toBe(source)
      chmodSync(source, 0o600)
    }
  })

  it('discards only a copy it made, for a message that was not sent', async () => {
    const source = write(join(outside, 'a.mp4'))
    const copy = await keepAttachedFile(deps(), 't-1', source)
    const pasted = write(join(kept(), '1a2b3c4d-pasted.txt'))
    for (const other of [source, pasted, join(kept(), 'missing.txt'), 7]) expect(await discardKeptFile(other)).toBe(false)
    expect(readFileSync(source, 'utf8')).toBe('clip')
    expect(readFileSync(pasted, 'utf8')).toBe('clip')
    expect(await discardKeptFile(copy)).toBe(true)
    expect(keptFiles()).toEqual(['1a2b3c4d-pasted.txt'])
    // Once is all: the path names nothing it keeps any more.
    expect(await discardKeptFile(copy)).toBe(false)
  })

  it('refuses what is not an absolute path', async () => {
    for (const path of [undefined, '', 'relative/a.mp4', 7]) {
      await expect(keepAttachedFile(deps(), 't-1', path)).rejects.toThrow('An attached file needs its path.')
    }
  })
})

describe("a send's two hops", () => {
  /** What the service answers main: the thread's project, and its Files folder (the home folder without one). */
  const threads: Record<string, { projectId?: string }> = { 'with-project': { projectId: 'p1' }, chat: {} }
  const request = vi.fn(async (method: string, params: { threadId: string }) => {
    const thread = threads[params.threadId]
    if (!thread) throw new Error('Thread not found')
    if (method === 'threads.get') return { thread }
    if (method === 'files.root') return { root: thread.projectId ? project : base }
    throw new Error(`unexpected ${method}`)
  })
  const invokeMain = (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = electron.handlers.get(channel)
    if (!handler) throw new Error(`No handler for ${channel}`)
    return Promise.resolve(handler({ sender: { id: 1 } }, ...args)).then(ipcResult)
  }
  let api: MousseAPI

  beforeAll(async () => {
    const inert = (target: object = {}): object => new Proxy(target, { get: (object, key) => key in object ? (object as Record<PropertyKey, unknown>)[key] : () => undefined })
    registerGuiIpc({
      guiMms: inert({ request, supports: async () => true, runWithSender: (_sender: unknown, run: () => unknown) => run() }),
      presentation: new PresentationState(),
      settings: inert(),
      browserView: inert(),
      repoRoot: ''
    } as unknown as GuiIpcServices, new WindowRoles())
    await import('../src/preload/index')
    api = electron.expose.mock.calls.find(([name]) => name === 'mousse')![1] as MousseAPI
  })
  beforeEach(() => {
    electron.temp.path = temp
    electron.invoke.mockReset()
    // The preload's calls reach main's handlers, as over IPC.
    electron.invoke.mockImplementation((channel: string, ...args: unknown[]) => Promise.resolve(electron.handlers.get(channel)!({ sender: { id: 1 } }, ...args)))
  })

  it("main keeps a copy for a file outside the thread's project folder, and none for one inside", async () => {
    const recording = write(join(outside, 'x.mp4'))
    expect(dirname(await invokeMain('attachments:keep', 'with-project', recording) as string)).toBe(kept('with-project'))
    const inside = write(join(project, 'a.ts'))
    expect(await invokeMain('attachments:keep', 'with-project', inside)).toBe(inside)
  })

  it("main counts a chat without a project as having no folder, though its Files panel shows the home folder", async () => {
    // `files.root` answers `base` for it, which holds the file; it is copied all the same.
    const recording = write(join(outside, 'x.mp4'))
    expect(dirname(await invokeMain('attachments:keep', 'chat', recording) as string)).toBe(kept('chat'))
    expect(await invokeMain('attachments:keep', 'unknown', recording)).toBe(recording)
  })

  it("the thread composer's file path is the kept copy for a picked file, its own path when no copy is kept", async () => {
    const recording = write(join(outside, 'x.mp4'))
    const file = new File(['clip'], 'x.mp4')
    electron.pathOf.mockImplementation((given) => (given === file ? recording : ''))
    expect(dirname(await api.threads.attachmentPath(file, 'chat'))).toBe(kept('chat'))
    // Before the thread is made: no copy, no call.
    electron.invoke.mockClear()
    expect(await api.threads.attachmentPath(file, null)).toBe(recording)
    expect(electron.invoke).not.toHaveBeenCalled()
    // Main failing to answer leaves the file's own path.
    electron.invoke.mockRejectedValueOnce(new Error('No handler'))
    expect(await api.threads.attachmentPath(file, 'chat')).toBe(recording)
  })

  it("the composer's discard reaches main and removes the copy, and nothing else", async () => {
    const recording = write(join(outside, 'x.mp4'))
    const file = new File(['clip'], 'x.mp4')
    electron.pathOf.mockImplementation((given) => (given === file ? recording : ''))
    const copy = await api.threads.attachmentPath(file, 'chat')
    expect(await api.threads.discardAttachmentCopy(recording)).toBe(false)
    expect(await api.threads.discardAttachmentCopy(copy)).toBe(true)
    expect(keptFiles('chat')).toEqual([])
    expect(readFileSync(recording, 'utf8')).toBe('clip')
  })

  it('a pasted file is still written to the attachment folder as before', async () => {
    electron.pathOf.mockReturnValue('')
    const path = await api.threads.attachmentPath(new File(['pasted'], 'notes.txt'), 'chat')
    expect(dirname(path)).toBe(kept('chat'))
    expect(readFileSync(path, 'utf8')).toBe('pasted')
  })
})
