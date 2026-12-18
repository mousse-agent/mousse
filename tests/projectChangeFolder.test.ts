import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, Handler>())
/** What the folder picker answers next; `null` is Cancel. */
const picked = vi.hoisted(() => ({ path: null as string | null, defaultPath: undefined as string | undefined }))

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {
    showOpenDialog: async (options: { defaultPath?: string }) => {
      picked.defaultPath = options.defaultPath
      return picked.path ? { canceled: false, filePaths: [picked.path] } : { canceled: true, filePaths: [] }
    }
  },
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { dispatchMethod } from '../src/mms/protocol/handlers'

let root: string
let home: string
let projects: ProjectManager

/** The window's daemon: the real protocol handlers over a real project list in `home`. */
const request = (method: string, params?: unknown): Promise<unknown> =>
  dispatchMethod({ mms: { projects } as never, globalSequence: () => 0, connection: { clientType: 'gui' } as never }, method, params as object)
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })

const folder = (name: string): string => {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}

beforeAll(() => {
  registerGuiIpc({ guiMms: inert({ request, runWithSender: (_sender: unknown, run: () => unknown) => run() }), presentation: new PresentationState(), settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-change-folder-'))
  home = folder('home')
  projects = new ProjectManager(home)
  picked.path = null
  picked.defaultPath = undefined
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('projects.setPath', () => {
  it('is answered only for a window on the computer that holds the project, and only for an absolute folder', async () => {
    const { id } = projects.openProject(folder('app'))
    const call = (clientType: 'gui' | 'bridge', params: object) =>
      dispatchMethod({ mms: { projects } as never, globalSequence: () => 0, connection: { clientType } as never }, 'projects.setPath', params)
    await expect(call('bridge', { projectId: id, path: folder('elsewhere') })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(call('gui', { projectId: id, path: 'relative/app' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(call('gui', { projectId: 'missing', path: folder('elsewhere') })).rejects.toMatchObject({ code: 'project_not_found' })
    expect(projects.getProject(id)?.path).toBe(join(root, 'app'))
  })
})
