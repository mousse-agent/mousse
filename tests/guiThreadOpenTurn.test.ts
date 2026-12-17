/**
 * What main tells a window about a thread's turn when the window opens it (`threads:select`, a side panel's
 * `threads:focus`). The window may hold a turn for the thread that it heard long ago: a thread of another computer is
 * heard only while it is open, and one of this computer only while no update is lost. An ended turn held from before
 * is not what the window holds while the thread is read, and a copy of another computer's thread kept on disk does not
 * say what its turn is now: only the read, or the live thread, does.
 *
 * Inputs: the thread is this computer's or another's; the turn held before the open is ended (stopped) or running;
 * the read says the run goes on, or that it really was cut off; the read is a saved copy; another thread is opened
 * before the read answers; the thread opens in the main pane or a side panel.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
const sent = vi.hoisted(() => [] as Array<{ channel: string; data: unknown }>)
const windows = vi.hoisted(() => [
  { isDestroyed: () => false, webContents: { id: 7, send: (channel: string, data: unknown) => void sent.push({ channel, data }) } }
])

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => windows },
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
import type { TurnPhase, TurnState, TurnStateSnapshot } from '../src/shared/types'

const LOCAL = 'thread-here'
const REMOTE = 'nod_studio:thread-there'
const OTHER = 'thread-other'

const turn = (threadId: string, phase: TurnPhase, turnId: string | null = 'run-1'): TurnState => ({ threadId, turnId, phase, updatedAt: '2026-12-17T10:00:00.000Z' })
const answer = (threadId: string, phase: TurnPhase, extra: Record<string, unknown> = {}) => ({
  messages: [], queue: [], claimed: [], connectionFailed: false,
  activeTurn: { active: phase === 'streaming', running: phase === 'streaming' },
  turnState: turn(threadId, phase, phase === 'stopped' ? 'run-1' : 'run-2'),
  ...extra
})

/** The service's answers to each thread's read: given at once, or held until the test lets one go. */
const reads = new Map<string, { value: unknown; held?: Promise<void> }>()
const read = async (threadId: string): Promise<unknown> => {
  const next = reads.get(threadId)
  if (!next) throw new Error(`no answer for ${threadId}`)
  await next.held
  return next.value
}
const listeners = new Map<string, Array<(payload: unknown) => void>>()
const guiMms = {
  on: (event: string, listener: (payload: unknown) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), listener]) },
  request: vi.fn(async () => ({})),
  snapshotThread: vi.fn(read),
  turnStatusForSender: vi.fn(async (_sender: number, threadId: string) => read(threadId)),
  runWithSender: (_sender: unknown, run: () => unknown) => run(),
  getCurrentSenderId: () => 7,
  getWindowBindingForSender: () => ({ profileId: 'profile-1' }),
  getBaseBinding: () => undefined
}
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(handlers.get(channel)!({ sender: { id: 7 } }, ...args))

/** The turn a window holds for the thread: what it would read now, as a new window or a reload does. */
const held = async (threadId: string): Promise<TurnState | undefined> => ((await invoke('turn:getSnapshot')) as TurnStateSnapshot)[threadId]
/** Every phase the window was told for the thread since `from`, alone or in a whole map. */
const told = (threadId: string, from: number): TurnPhase[] => sent.slice(from).flatMap(({ channel, data }) => {
  if (channel === 'orchestrator:turn-state') return (data as TurnState).threadId === threadId ? [(data as TurnState).phase] : []
  if (channel === 'turns:state') {
    const state = (data as TurnStateSnapshot)[threadId]
    return state ? [state.phase] : []
  }
  return []
})
const lastTold = (threadId: string, from: number): TurnState | undefined =>
  sent.slice(from).filter(({ channel, data }) => channel === 'orchestrator:turn-state' && (data as TurnState).threadId === threadId).map(({ data }) => data as TurnState).at(-1)

/** The window opened the thread when its run was stopped, then opened another one. */
async function seenStopped(threadId: string): Promise<void> {
  reads.set(threadId, { value: answer(threadId, 'stopped') })
  await invoke('threads:select', threadId)
  expect((await held(threadId))?.phase).toBe('stopped')
  await invoke('threads:select', OTHER)
}

/** The read of `threadId` answers only once the returned function is called. */
function holdRead(threadId: string, value: unknown): () => void {
  let release!: () => void
  reads.set(threadId, { value, held: new Promise<void>((resolve) => (release = resolve)) })
  return release
}

beforeAll(() => {
  registerGuiIpc({ guiMms: inert(guiMms), presentation: new PresentationState(), settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
})

beforeEach(() => {
  reads.clear()
  reads.set(OTHER, { value: answer(OTHER, 'completed') })
})

describe('opening a thread the window last saw stopped', () => {
  it.each([
    ['this computer', LOCAL],
    ['another computer', REMOTE]
  ])('of %s, whose run went on since: holds no stopped turn while it is read, then shows the run', async (_where, threadId) => {
    await seenStopped(threadId)
    const release = holdRead(threadId, answer(threadId, 'streaming'))
    const from = sent.length
    const opening = invoke('threads:select', threadId)
    await vi.waitFor(() => expect(guiMms.snapshotThread).toHaveBeenLastCalledWith(threadId))
    expect(await held(threadId)).toBeUndefined()
    release()
    await opening
    expect(told(threadId, from)).not.toContain('stopped')
    expect(lastTold(threadId, from)?.phase).toBe('streaming')
    expect((await held(threadId))?.phase).toBe('streaming')
  })

  it.each([
    ['this computer', LOCAL],
    ['another computer', REMOTE]
  ])('of %s, whose run really was cut off (a restart, a Stop): says it is stopped once the read says so', async (_where, threadId) => {
    await seenStopped(threadId)
    const release = holdRead(threadId, answer(threadId, 'stopped'))
    const from = sent.length
    const opening = invoke('threads:select', threadId)
    await vi.waitFor(() => expect(guiMms.snapshotThread).toHaveBeenLastCalledWith(threadId))
    release()
    await opening
    expect(lastTold(threadId, from)?.phase).toBe('stopped')
    expect((await held(threadId))?.phase).toBe('stopped')
  })

  it("of another computer, answered from the copy kept on disk: never says the copy's stopped turn, and the live thread's turn shows", async () => {
    await seenStopped(REMOTE)
    reads.set(REMOTE, { value: answer(REMOTE, 'stopped', { savedCopy: true }) })
    const from = sent.length
    await invoke('threads:select', REMOTE)
    expect(told(REMOTE, from)).not.toContain('stopped')
    expect(await held(REMOTE)).toBeUndefined()
    // The live thread arrives: its turn is what the window shows.
    for (const listener of listeners.get('window-event') ?? []) {
      listener({ senderId: 7, event: { type: 'turn.state', data: turn(REMOTE, 'streaming', 'run-2'), threadId: REMOTE, profileId: 'profile-1', sequence: 1 } })
    }
    expect(lastTold(REMOTE, from)?.phase).toBe('streaming')
    expect((await held(REMOTE))?.phase).toBe('streaming')
  })

  it.each([
    ['opened twice in a row', [REMOTE]],
    ['opened, left and opened again', [OTHER, REMOTE]]
  ])('of another computer, %s before the first read answers: the stopped turn does not come back', async (_how, then) => {
    await seenStopped(REMOTE)
    const release = holdRead(REMOTE, answer(REMOTE, 'stopped', { savedCopy: true }))
    const from = sent.length
    const first = invoke('threads:select', REMOTE)
    await vi.waitFor(() => expect(guiMms.snapshotThread).toHaveBeenLastCalledWith(REMOTE))
    const later = then.map((threadId) => invoke('threads:select', threadId))
    release()
    await Promise.all([first, ...later])
    expect(told(REMOTE, from)).not.toContain('stopped')
    expect(await held(REMOTE)).toBeUndefined()
  })

  it('keeps the stopped turn when another thread is opened before the read answers', async () => {
    await seenStopped(LOCAL)
    const release = holdRead(LOCAL, answer(LOCAL, 'stopped'))
    const opening = invoke('threads:select', LOCAL)
    await vi.waitFor(() => expect(guiMms.snapshotThread).toHaveBeenLastCalledWith(LOCAL))
    await invoke('threads:select', OTHER)
    release()
    await opening
    expect((await held(LOCAL))?.phase).toBe('stopped')
  })
})

describe('opening a thread the window holds as running', () => {
  it('keeps it while the thread is read', async () => {
    reads.set(LOCAL, { value: answer(LOCAL, 'streaming') })
    await invoke('threads:select', LOCAL)
    await invoke('threads:select', OTHER)
    const release = holdRead(LOCAL, answer(LOCAL, 'streaming'))
    const opening = invoke('threads:select', LOCAL)
    await vi.waitFor(() => expect(guiMms.snapshotThread).toHaveBeenLastCalledWith(LOCAL))
    expect((await held(LOCAL))?.phase).toBe('streaming')
    release()
    await opening
  })
})

describe('a side panel opening a thread the window last saw stopped', () => {
  /** The side panel's reads of the thread's turn, answered one by one as the test says. */
  function sideReads(threadId: string) {
    const answers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
    guiMms.turnStatusForSender.mockImplementation(async (_sender: number, id: string) =>
      id === threadId ? new Promise((resolve, reject) => answers.push({ resolve, reject })) : read(id))
    return answers
  }
  afterEach(() => guiMms.turnStatusForSender.mockImplementation(async (_sender: number, threadId: string) => read(threadId)))

  it.each([
    ['goes on', 'streaming'],
    ['really was cut off', 'stopped']
  ] as const)('holds no stopped turn while it is read, then shows the turn as read when its run %s', async (_how, phase) => {
    await seenStopped(LOCAL)
    const answers = sideReads(LOCAL)
    const from = sent.length
    await invoke('threads:focus', LOCAL, true)
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    expect(await held(LOCAL)).toBeUndefined()
    answers[0]!.resolve(answer(LOCAL, phase))
    await vi.waitFor(() => expect(lastTold(LOCAL, from)?.phase).toBe(phase))
    expect((await held(LOCAL))?.phase).toBe(phase)
    await invoke('threads:focus', LOCAL, false)
  })

  it('keeps the turn it had when its read fails', async () => {
    await seenStopped(LOCAL)
    const answers = sideReads(LOCAL)
    await invoke('threads:focus', LOCAL, true)
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    answers[0]!.reject(new Error('read failed'))
    await vi.waitFor(async () => expect((await held(LOCAL))?.phase).toBe('stopped'))
    await invoke('threads:focus', LOCAL, false)
  })

  it.each([
    ['fails', 'fails', undefined],
    ['fails', 'says the run goes on', 'streaming'],
    ['says the run stopped', 'says the run goes on', 'streaming']
  ] as const)('closed and opened again while its first read is out: the first read, which %s, changes nothing, and the second %s', async (first, _second, phase) => {
    await seenStopped(LOCAL)
    const answers = sideReads(LOCAL)
    const from = sent.length
    await invoke('threads:focus', LOCAL, true)
    await invoke('threads:focus', LOCAL, false)
    await invoke('threads:focus', LOCAL, true)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    if (first === 'fails') answers[0]!.reject(new Error('read failed'))
    else answers[0]!.resolve(answer(LOCAL, 'stopped'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await held(LOCAL)).toBeUndefined()
    expect(told(LOCAL, from)).not.toContain('stopped')
    if (phase) answers[1]!.resolve(answer(LOCAL, phase))
    else answers[1]!.reject(new Error('read failed'))
    await vi.waitFor(async () => expect((await held(LOCAL))?.phase).toBe(phase ?? 'stopped'))
    await invoke('threads:focus', LOCAL, false)
  })

  it("of another computer, answered from the copy kept on disk: does not take the copy's turn", async () => {
    await seenStopped(REMOTE)
    reads.set(REMOTE, { value: answer(REMOTE, 'stopped', { savedCopy: true }) })
    const from = sent.length
    await invoke('threads:focus', REMOTE, true)
    await vi.waitFor(() => expect(guiMms.turnStatusForSender).toHaveBeenLastCalledWith(7, REMOTE))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(told(REMOTE, from)).toEqual([])
    expect(await held(REMOTE)).toBeUndefined()
    await invoke('threads:focus', REMOTE, false)
  })
})

describe('a read of the opened thread that fails', () => {
  it('leaves the thread with the turn it had', async () => {
    await seenStopped(LOCAL)
    reads.delete(LOCAL)
    await expect(invoke('threads:select', LOCAL)).rejects.toThrow('no answer')
    expect((await held(LOCAL))?.phase).toBe('stopped')
  })
})
