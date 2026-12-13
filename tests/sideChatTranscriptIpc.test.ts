/**
 * A side chat reads its thread's whole transcript (`orchestrator:getMessages`). The service answers a thread's newest
 * page with `earlier` naming the older messages; the handler reads them page by page, so a side chat longer than one
 * page keeps every row (its replacement after a branch switch keeps the rows it shares).
 */
import { beforeAll, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'

const transcript = Array.from({ length: 650 }, (_, index) => ({ id: `m${index}`, role: 'user', content: `${index}`, timestamp: '2026-11-30T00:00:00.000Z' }))
/** The service: the newest 200, then pages of the requested size before a cursor (`thread.messages`). */
const snapshotThread = vi.fn(async () => ({ messages: transcript.slice(-200), earlier: { before: 'm450', count: 450 } }))
const request = vi.fn(async (method: string, params?: unknown) => {
  if (method !== 'thread.messages') return {}
  const { before, limit } = params as { before: string; limit: number }
  const end = transcript.findIndex((row) => row.id === before)
  const start = Math.max(0, end - limit)
  return { messages: transcript.slice(start, end), ...(start > 0 ? { earlier: { before: transcript[start]!.id, count: start } } : {}) }
})
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })

beforeAll(() => {
  const guiMms = { request, snapshotThread, runWithSender: (_sender: unknown, run: () => unknown) => run(), getCurrentSenderId: () => null, getWindowBindingForSender: () => undefined, getBaseBinding: () => undefined }
  registerGuiIpc({ guiMms: inert(guiMms), presentation: new PresentationState(), settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
})

it("gives a side chat every message of a thread longer than one page, oldest first", async () => {
  const messages = await handlers.get('orchestrator:getMessages')!({ sender: { id: 1 } }, 'side') as Array<{ id: string }>
  expect(messages.map((row) => row.id)).toEqual(transcript.map((row) => row.id))
})
