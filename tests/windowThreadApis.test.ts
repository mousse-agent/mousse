// @vitest-environment jsdom
/**
 * The window APIs that name a thread, and what each does with a thread of another computer (#2202). The list is read
 * from the preload's own types (`MousseAPI`): any parameter named `threadId`, or whose type has a `threadId`. Each API
 * is then called through the real preload and the real main handlers, against a service that answers through the real
 * `ThreadRouter`, so what happens to the thread is observed, not written down:
 *
 * - routed: the router reached the thread's computer for a call (its client or a stream), or answered it itself; or the
 *   call is one the router leaves to this computer's handler on purpose (`HANDLED_HERE`, with the test that shows it).
 * - refused: a call reaches a method that stays on this computer; the window says "This happens on <computer>".
 * - no thread: the API calls the service, but no call names the thread.
 * - no call: the API never calls the service.
 *
 * A call that fails before the router decides, or that the router lets through to this computer's handler without a
 * reason, fails the test: naming the thread is not proof it was routed. Every API that does not route is listed below
 * with why, so a new one has to be classified on purpose.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
type Listener = (event: unknown, ...args: unknown[]) => void
const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>(),
  expose: vi.fn(),
  windows: [] as unknown[],
  temp: ''
}))

// A window that stays open: what main listens for on it (closing, navigating) never happens.
const sender = { id: 1, isDestroyed: () => false, mainFrame: {}, on() {}, once() {} }
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { electron.handlers.set(channel, handler) }, removeHandler() {}, removeAllListeners() {}, on() {} },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = electron.handlers.get(channel)
      if (!handler) return Promise.reject(new Error(`No main handler for ${channel}`))
      return Promise.resolve().then(() => handler({ sender, senderFrame: sender.mainFrame }, ...args))
    },
    on: (channel: string, listener: Listener) => {
      const set = electron.listeners.get(channel) ?? new Set()
      set.add(listener)
      electron.listeners.set(channel, set)
    },
    removeListener: (channel: string, listener: Listener) => { electron.listeners.get(channel)?.delete(listener) },
    send() {},
    sendSync: () => null
  },
  contextBridge: { exposeInMainWorld: electron.expose },
  webFrame: {},
  webUtils: { getPathForFile: () => '/here/notes.txt' },
  BrowserWindow: { getAllWindows: () => electron.windows, fromWebContents: () => null },
  Notification: class { static isSupported() { return false } },
  // Files main writes for a drag go to a folder of the test's own.
  app: { getPath: () => electron.temp, getVersion: () => '0.0.0', on() {} },
  // A file picked for a page of the thread's browser (`browser.chooseViewFiles`).
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [__filename] }) },
  shell: {},
  clipboard: {},
  nativeTheme: { on() {} },
  screen: { on() {}, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { EventEmitter } from 'node:events'
import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { readThreadEditorFile, writeThreadEditorFile } from '../src/main/mms/guiDaemonCompatibility'
import { ThreadRouter } from '../src/mms/bridge/routed/ThreadRouter'
import { FILE_WORKSPACE_BINDING_CAPABILITY } from '../src/mms/protocol/types'
import type { HandlerContext } from '../src/mms/protocol/handlers'
import { localOnlyRefusal, type LocalOnlyRefusal } from '../src/shared/bridge/computerErrors'
import { qualifyId } from '../src/shared/threadRef'
import { routedVersions } from '../src/shared/bridge/routed'
import { ToastHost, dismissToast } from '../src/renderer/components/ui/Toast'
import { LOCAL_ONLY_REPEAT_MS, resetLocalOnlyRefusalsForTests, runWithToast, showLocalOnlyRefusal } from '../src/renderer/lib/actionToast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const THIS_FILE = 'tests/windowThreadApis.test.ts'

/**
 * APIs that name a thread and stay on this computer on purpose: they are refused for a thread of another computer (the
 * window then says which computer the action happens on), or they read this computer's service without the thread.
 */
const LOCAL_ONLY: Readonly<Record<string, string>> = {
  'app.getFilesRoot': 'The folder of a thread of this computer, for its Files panel; another computer’s thread is browsed through files.list.',
  'editors.remoteRoute': 'Reads how this computer reaches the thread’s computer for an editor (its own SSH settings), by the computer the id names.'
}

/** APIs that name a thread and never call the service: the window or main does the work on its own. */
const WINDOW_LOCAL: Readonly<Record<string, string>> = {
  'threads.attachmentPath': 'A file picked in this window is a file of this computer; the window reads its path (a pasted one is staged by main).',
  'fileDrag.start': 'Drags a file of this computer out of the window.',
  'fileDrag.startComposerFile': 'Drags a file of this computer, attached in the composer, out of the window.',
  'pill.openThread': 'The pill asks the main window to show the thread; that window then reads it.',
  'pill.setCurrentThread': 'The pill tells main which thread it shows, for the pill’s own presentation.',
  'speech.voiceConversation': 'Names the conversation a voice chat talks in, kept with main’s microphone claim; its turns are sent as messages.'
}

/**
 * APIs this test cannot drive to the service, with where their call is covered. Keep this short: give the API what it
 * needs (`ARGS`, or a stub above) before adding to it.
 */
const NOT_DRIVEN: Readonly<Record<string, string>> = {
  'editors.openRemote': 'Needs an installed editor before it asks anything (tests/editorsRemote.test.ts).',
  'applets.get': 'Needs the window that owns the applet host; reads applets.get with the thread (tests/appletPageGoneBackstop.test.ts).',
  'applets.mount': 'Needs the window that owns the applet host; reads applets.get with the thread (tests/appletPageGoneBackstop.test.ts).',
  'applets.export': 'Needs the window that owns the applet host; reads applets.get with the thread (tests/appletPageGoneBackstop.test.ts).',
  'inAppBrowser.registerTab': 'Goes through the window’s attached browser host, on the window’s own connection (tests/browserIpcHandlers.test.ts).',
  'inAppBrowser.selectTab': 'Goes through the window’s attached browser host, on the window’s own connection (tests/browserIpcHandlers.test.ts).',
  'inAppBrowser.setTabOwner': 'Goes through the window’s attached browser host, on the window’s own connection (tests/browserIpcHandlers.test.ts).',
  'extensions.setConnection': 'Registered via registerExtensionIpc; extensions stay on this computer (src/shared/bridge/routed.ts, tests/extensions/panelRuntimeSecurity.test.ts).'
}

/** Gaps this check found that are not fixed yet: each is a follow-up of #2202. Remove an entry once its API routes. */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  'subagents.fork': 'Forked subagent reviews are local-only in Slice 1 (#3457); remote routing is tracked under #3456.',
  'subagents.attachTakeaway': 'Subagent takeaways are local-only in Slice 1 (#3457); remote routing is tracked under #3456.',
  'subagents.cancelTakeaway': 'Subagent takeaways are local-only in Slice 1 (#3457); remote routing is tracked under #3456.'
}

/** A file in the attachment folder of `thread-1` on the thread's computer. */
const ATTACHED = '/tmp/mousse-attachments/thread-1/1a2b3c4d-notes.txt'

/** Arguments for APIs the types alone do not give enough to reach the service with. */
const ARGS: Readonly<Record<string, (thread: string) => unknown[]>> = {
  'threads.applySettings': (thread) => [thread, { permissionMode: 'default' }, 1],
  // An automation of another computer is named the way its threads are.
  'scheduled.update': (thread) => [qualifyId(NODE, 'job-1'), { threadId: thread }],
  'browser.chooseViewFiles': (thread) => [{ threadId: thread, viewId: 'view-1', holdId: 'hold_1', multiple: false }],
  // A file in the thread's attachment folder there: main takes no other path for it.
  'threads.attachedFile': (thread) => [thread, ATTACHED],
  // Only a video streams.
  'threads.attachedFileMedia': (thread) => [thread, '/tmp/mousse-attachments/thread-1/1a2b3c4d-clip.mp4'],
  'threads.handedFileMedia': (thread) => [thread, 'message-1', 'file-1', '/work/clip.mp4'],
  'threads.saveAttachedFile': (thread) => [thread, ATTACHED, 'notes.txt'],
  // Both parent and child live on the same computer.
  'subagents.attachTakeaway': (thread) => [{ threadId: thread, childThreadId: qualifyId(NODE, 'child-1'), text: 'takeaway' }]
}

// ---------------------------------------------------------------------------------------------------------
// The window APIs that name a thread, from the preload's types

interface ThreadApi {
  path: string
  args: unknown[]
}

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')

function threadApis(): ThreadApi[] {
  const root = join(__dirname, '..')
  const file = join(root, 'src', 'preload', 'index.ts')
  const config = ts.readConfigFile(join(root, 'tsconfig.node.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  const program = ts.createProgram([file], { ...parsed.options, noEmit: true, skipLibCheck: true })
  const checker = program.getTypeChecker()
  const alias = program.getSourceFile(file)!.statements.find(
    (node): node is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(node) && node.name.text === 'MousseAPI'
  )
  if (!alias) throw new Error('src/preload/index.ts no longer exports `type MousseAPI`; point this test at the window API type.')
  const typeOf = (symbol: ts.Symbol) => checker.getTypeOfSymbolAtLocation(symbol, alias)
  const members = (type: ts.Type): ts.Type[] => (type.isUnion() ? type.types : [type])
  const namesThread = (type: ts.Type): boolean => members(checker.getNonNullableType(type)).some((member) => !!member.getProperty('threadId'))
  /** A value of `type` with only its required fields, and the thread wherever a `threadId` goes. */
  const sample = (type: ts.Type, depth: number): unknown => {
    type = checker.getNonNullableType(type)
    if (type.isUnion()) return sample(type.types.find((member) => !!member.getProperty('threadId')) ?? type.types[0]!, depth)
    if (type.isStringLiteral() || type.isNumberLiteral()) return type.value
    if (type.flags & ts.TypeFlags.StringLike) return 'x'
    if (type.flags & ts.TypeFlags.NumberLike) return 1
    if (type.flags & ts.TypeFlags.BooleanLike) return false
    if (checker.isArrayType(type)) return []
    if (type.getCallSignatures().length) return () => undefined
    if (type.symbol?.name === 'File') return new File(['x'], 'notes.txt')
    if (depth > 3 || !(type.flags & ts.TypeFlags.Object)) return undefined
    const value: Record<string, unknown> = {}
    for (const property of type.getProperties())
      // The thread a call starts from (`originThreadId`) is the same thread of that computer.
      if (property.name === 'threadId' || property.name === 'originThreadId') value[property.name] = REMOTE
      else if (!(property.flags & ts.SymbolFlags.Optional)) value[property.name] = sample(typeOf(property), depth + 1)
    return value
  }
  const found: ThreadApi[] = []
  const walk = (type: ts.Type, path: string, depth: number): void => {
    for (const property of type.getProperties()) {
      const propertyType = typeOf(property)
      const name = path ? `${path}.${property.name}` : property.name
      const signature = propertyType.getCallSignatures()[0]
      if (!signature) {
        if (depth < 3 && propertyType.flags & ts.TypeFlags.Object) walk(propertyType, name, depth + 1)
        continue
      }
      const params = signature.getParameters()
      const thread = params.map((parameter) => /^threadIds?$/.test(parameter.name) || namesThread(typeOf(parameter)))
      if (!thread.includes(true)) continue
      const args = params.map((parameter, index) => {
        if (parameter.name === 'threadId') return REMOTE
        if (parameter.name === 'threadIds') return [REMOTE]
        const declaration = parameter.valueDeclaration
        const optional = !!declaration && ts.isParameter(declaration) && !!declaration.questionToken
        return optional && !thread[index] ? undefined : sample(typeOf(parameter), 0)
      })
      found.push({ path: name, args })
    }
  }
  walk(checker.getTypeAtLocation(alias.name), '', 0)
  return found
}

// ---------------------------------------------------------------------------------------------------------
// The service, answered by the real router

/**
 * What the router did with one service call: forwarded it to the thread's computer (its client was called), answered it
 * itself (a result without the client), refused it as local-only, let it through to this computer's handler (`here`),
 * or failed it before any of that (`failed`, with the error). `pending` until the router answers; a call still waiting
 * counts as routed once the router reached the thread's computer for it (`forwarded`).
 */
type Verdict = 'routed' | 'refused' | 'here' | 'failed' | 'pending'
interface Call { api: string | undefined; method: string; params: unknown; verdict: Verdict; forwarded: boolean; error?: string }
const calls: Call[] = []
const calling = new AsyncLocalStorage<string>()
/** The service call the router is working on, so its client marks that call as forwarded. */
const forwarding = new AsyncLocalStorage<Call>()
const inert = (base: object = {}): object => new Proxy(base, {
  get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined)
})
const forwarded = (): void => { const call = forwarding.getStore(); if (call) call.forwarded = true }
/** The routed rows the thread's computer takes: every one this computer has, unless a test says otherwise. */
let advertised: Record<string, number> = routedVersions()
/** The calls that reached the thread's computer, and what it answers them with. */
const peerCalls: Array<{ node: string; method: string; params: unknown }> = []
const PEER_REPLIES: Readonly<Record<string, unknown>> = { 'browser.view.files': { token: 'files_0123', count: 1 } }
const router = new ThreadRouter({
  // Terminal output the router reads goes to this computer's windows as events.
  services: { events: { emit() {} } } as never,
  net: { runtime: () => ({ identity: { self: () => ({ node: 'nod_9876543210abcdefghjkmnpqrs' }) } }) } as never,
  peers: { client: () => ({}) as never, computers: () => [], online: () => true, name: () => 'Studio PC', nextChange: async () => undefined },
  enabled: () => true,
  // The thread's computer, through its client or a stream the hub attaches: every way the router reaches it marks the
  // call as forwarded.
  hub: inert({ attach: async () => { forwarded(); throw new Error('This test attaches no streams.') } }) as never,
  signal: new AbortController().signal,
  client: {
    call: async (node: string, method: string, params: unknown) => {
      forwarded()
      peerCalls.push({ node, method, params })
      return PEER_REPLIES[method] ?? {}
    },
    openStream: async () => { forwarded(); throw new Error('This test opens no streams.') },
    // Asking which rows that computer takes is not reaching it with the call: only a call counts as routed.
    versionsOrRefusal: async () => advertised
  } as never
})
/**
 * Methods the router leaves to this computer's handler even with another computer's thread, on purpose, and the test
 * that shows that handler works for it. A call of any other method that names another computer's thread and is let
 * through is a gap.
 */
const HANDLED_HERE: Readonly<Record<string, string>> = {
  'threads.focus': 'The handler holds the thread through ThreadRouter.focus, which attaches it on its computer (tests/net/bridge/routed/router.test.ts).',
  'threads.reorder': 'A window’s drag places another computer’s rows among this computer’s own; order is an overlay each computer keeps (tests/net/bridge/routed/mergedListsLinked.test.ts).'
}
/** What main's own follow-up reads need to go on; the outcome is decided by the call before them. */
const REPLIES: Readonly<Record<string, unknown>> = {
  'projects.list': { projects: [] },
  'threads.list': { threads: [] },
  capabilities: { methods: [] }
}
const request = async (method: string, params?: unknown): Promise<unknown> => {
  const call: Call = { api: calling.getStore(), method, params, verdict: 'pending', forwarded: false }
  calls.push(call)
  try {
    const routed = await forwarding.run(call, () => router.dispatch(
      { mms: {} as never, globalSequence: () => 0, connection: { id: 'window-1', clientType: 'gui', capabilities: new Set() } } as unknown as HandlerContext,
      method,
      params ?? {}
    ))
    call.verdict = routed ? 'routed' : 'here'
    return routed?.result ?? REPLIES[method] ?? {}
  } catch (error) {
    // Only a call the router forwarded, or refused as local-only, counts; any other failure is the test's to explain.
    call.verdict = localOnlyRefusal(error) ? 'refused' : call.forwarded ? 'routed' : 'failed'
    if (call.verdict === 'failed') call.error = `${(error as { code?: string }).code ?? 'error'}: ${(error as Error).message}`
    throw error
  }
}
const editorClient = { hello: { capabilities: [FILE_WORKSPACE_BINDING_CAPABILITY] }, request } as never
const bus = new EventEmitter()
/** The profile the window is bound to now; a test switches it. */
let windowBinding: { profileId: string; epoch: number } | null = { profileId: 'profile', epoch: 1 }
const guiMms = inert({
  request,
  on: bus.on.bind(bus),
  runWithSender: (_sender: unknown, run: () => unknown) => run(),
  supports: async () => true,
  getCurrentSenderId: () => sender.id,
  getWindowBindingForSender: () => windowBinding,
  getWindowBinding: () => ({ profileId: 'profile', epoch: 1 }),
  getBaseBinding: () => ({ profileId: 'profile', epoch: 1 }),
  readThreadEditorFile: (params: Record<string, unknown>, expectedRoot?: string) => readThreadEditorFile(editorClient, params, expectedRoot),
  writeThreadEditorFile: (params: Record<string, unknown>, expectedRoot?: string) => writeThreadEditorFile(editorClient, params, expectedRoot),
  snapshotThread: (threadId: string) => request('thread.snapshot', { threadId })
})

let api: Record<string, unknown>
let apis: ThreadApi[]

beforeAll(async () => {
  electron.temp = mkdtempSync(join(tmpdir(), 'mousse-window-apis-'))
  registerGuiIpc({ guiMms, presentation: new PresentationState(), settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
  await import('../src/preload/index')
  api = electron.expose.mock.calls.find(([name]) => name === 'mousse')![1]
  apis = threadApis()
}, 60_000)
afterAll(() => { rmSync(electron.temp, { recursive: true, force: true }) })

const mentionsThread = (value: unknown): boolean => {
  try { return JSON.stringify(value ?? null).includes(REMOTE) } catch { return false }
}

type Outcome = 'routed' | 'refused' | 'no thread' | 'no call' | 'failed' | 'let through' | 'no answer'

/** What the API does with a thread of another computer, and the service calls it made. */
async function outcomeOf(entry: ThreadApi): Promise<{ outcome: Outcome; calls: string[]; error?: string }> {
  const fn = entry.path.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], api)
  if (typeof fn !== 'function') throw new Error(`${entry.path} is not a function on the exposed API`)
  const args = ARGS[entry.path]?.(REMOTE) ?? entry.args
  let error: string | undefined
  await calling.run(entry.path, async () => {
    try {
      // A call that waits on something this test does not answer is over once the service has been called.
      await Promise.race([(fn as (...values: unknown[]) => unknown)(...args), new Promise((done) => setTimeout(done, 300))])
    } catch (thrown) {
      error = (thrown as { message?: string } | null)?.message ?? String(thrown)
    }
  })
  const own = calls.filter((call) => call.api === entry.path)
  const letThrough = (call: Call) => call.verdict === 'here' && mentionsThread(call.params)
  const stuck = (call: Call) => call.verdict === 'pending' && !call.forwarded
  const outcome: Outcome = own.some((call) => call.verdict === 'failed')
    ? 'failed'
    : own.some(stuck)
      ? 'no answer'
    : own.some((call) => call.verdict === 'refused')
      ? 'refused'
      : own.some((call) => letThrough(call) && !Object.hasOwn(HANDLED_HERE, call.method))
        ? 'let through'
        : own.some((call) => call.verdict === 'routed' || call.forwarded || letThrough(call))
          ? 'routed'
          : own.length
            ? 'no thread'
            : 'no call'
  const describe = (call: Call) =>
    `${call.method} (${call.verdict === 'failed' ? `failed before routing: ${call.error}` : call.verdict === 'pending' && call.forwarded ? 'routed, still waiting' : call.verdict}${mentionsThread(call.params) ? '' : ', no thread'})`
  return { outcome, calls: own.map(describe), ...(error ? { error } : {}) }
}

describe('window APIs that name a thread', () => {
  it('each routes a thread of another computer, or is listed with why it does not', async () => {
    // Sanity: the list is read from the types, and finds the APIs everyone knows take a thread.
    expect(apis.map((entry) => entry.path)).toEqual(expect.arrayContaining(['orchestrator.sendToThread', 'queue.enqueue', 'threads.rename', 'pty.create']))
    const problems: string[] = []
    const lists: Record<string, Readonly<Record<string, string>>> = { LOCAL_ONLY, WINDOW_LOCAL, NOT_DRIVEN, KNOWN_GAPS }
    for (const entry of apis) {
      const { outcome, calls: made, error } = await outcomeOf(entry)
      const listed = Object.entries(lists).filter(([, list]) => Object.hasOwn(list, entry.path)).map(([name]) => name)
      const seen = `${outcome}${made.length ? `: ${made.join(', ')}` : ''}${error ? ` [failed: ${error}]` : ''}`
      if (listed.length > 1) problems.push(`${entry.path} is listed in ${listed.join(' and ')}; keep one.`)
      if (outcome === 'failed') {
        problems.push(`${entry.path} failed before the router could route it (${seen}). Give it arguments that reach the router in ARGS in ${THIS_FILE}, or fix the call.`)
        continue
      }
      if (outcome === 'no answer') {
        problems.push(`${entry.path} called the service, and the router neither answered nor reached the thread's computer in time (${seen}). Find what it waits on.`)
        continue
      }
      if (outcome === 'let through') {
        problems.push(`${entry.path} reaches this computer's handler with another computer's thread (${seen}). Route the method, or add it to HANDLED_HERE in ${THIS_FILE} with the test that shows its handler works for that thread.`)
        continue
      }
      if (outcome === 'routed') {
        if (listed.length) problems.push(`${entry.path} routes now (${seen}). Remove it from ${listed.join(', ')} in ${THIS_FILE}.`)
        continue
      }
      if (!listed.length) {
        const fix =
          outcome === 'refused' ? `add a routed row for the method in src/shared/bridge/routed.ts, or add '${entry.path}': '<why it happens only on the thread's computer>' to LOCAL_ONLY`
          : outcome === 'no thread' ? `pass the thread's id to the service call in its main handler, or add '${entry.path}': '<why it uses this computer without the thread>' to LOCAL_ONLY`
          : `add '${entry.path}': '<what it does without the service>' to WINDOW_LOCAL, or give it arguments that reach the service in ARGS`
        problems.push(`${entry.path} takes a thread but does not route it (${seen}). Route it, or ${fix} in ${THIS_FILE}.`)
        continue
      }
      const [list] = listed
      if (list === 'LOCAL_ONLY' && outcome === 'no call') problems.push(`${entry.path} is in LOCAL_ONLY but calls no service (${seen}). Move it to WINDOW_LOCAL.`)
      if (list === 'WINDOW_LOCAL' && outcome !== 'no call') problems.push(`${entry.path} is in WINDOW_LOCAL but calls the service (${seen}). Route it, or move it to LOCAL_ONLY with why.`)
      if (!lists[list!]![entry.path]!.trim()) problems.push(`${entry.path} needs a reason in ${list}.`)
    }
    const reachedHere = new Set(calls.filter((call) => call.verdict === 'here' && mentionsThread(call.params)).map((call) => call.method))
    for (const method of Object.keys(HANDLED_HERE))
      if (!reachedHere.has(method)) problems.push(`${method} in HANDLED_HERE is not reached with another computer's thread any more. Remove it from ${THIS_FILE}.`)
    const known = new Set(apis.map((entry) => entry.path))
    for (const [name, list] of Object.entries(lists))
      for (const path of Object.keys(list))
        if (!known.has(path)) problems.push(`${path} in ${name} is not a window API that takes a thread any more. Remove it from ${THIS_FILE}.`)
    expect(problems).toEqual([])
  }, 60_000)
})

describe('files for a page in the browser of a thread on another computer', () => {
  const ask = () => (api.browser as { chooseViewFiles(request: unknown): Promise<unknown> }).chooseViewFiles({ threadId: REMOTE, viewId: 'view-1', holdId: 'hold_1', multiple: false })

  it('go there as names and bytes, and its token reaches the window', async () => {
    peerCalls.length = 0
    // The dialog picks this file (the electron stub above).
    expect(await ask()).toEqual({ token: 'files_0123', count: 1 })
    expect(peerCalls).toEqual([{
      node: NODE,
      method: 'browser.view.files',
      params: { threadId: 'thread-1', viewId: 'view-1', holdId: 'hold_1', files: [{ name: basename(__filename), data: readFileSync(__filename).toString('base64') }] }
    }])
  })

  it('to a computer whose Mousse takes none, say to update it there, and nothing goes', async () => {
    peerCalls.length = 0
    advertised = { 'browser.view.get': 1 }
    try {
      expect(await ask()).toEqual({ refused: 'Update Mousse on Studio PC to give its pages files.' })
      expect(peerCalls).toEqual([])
    } finally {
      advertised = routedVersions()
    }
  })
})

describe('a refusal that names the computer', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  afterEach(() => {
    act(() => dismissToast())
    resetLocalOnlyRefusalsForTests()
    electron.windows.length = 0
    windowBinding = { profileId: 'profile', epoch: 1 }
  })
  const toasts = () => [...document.querySelectorAll('[role="status"], [role="alert"]')].map((node) => node.textContent ?? '')

  it('reaches the window that made the call, and shows there as a message', async () => {
    await act(async () => root.render(createElement(ToastHost)))
    // The window's view of what main sends it on `app:localOnlyRefusal`: the preload's listener, as App.tsx installs it.
    const app = api.app as { onLocalOnlyRefusal: (cb: (refusal: LocalOnlyRefusal) => void) => () => void }
    const stop = app.onLocalOnlyRefusal(showLocalOnlyRefusal)
    const send = vi.fn((channel: string, value: unknown) => { for (const listener of electron.listeners.get(channel) ?? []) listener({}, value) })
    electron.windows.push({ isDestroyed: () => false, webContents: { id: sender.id, send } }, { isDestroyed: () => false, webContents: { id: 2, send: vi.fn() } })

    // A call through the real router: the thread's id reaches a method that stays on this computer.
    const failure = await (api.app as { getFilesRoot: (id: string) => Promise<unknown> }).getFilesRoot(REMOTE).catch((error: unknown) => error)
    const refusal = localOnlyRefusal(failure)
    expect(refusal).toEqual({ node: NODE, name: 'Studio PC', method: 'files.root', message: 'This happens on Studio PC, not from here.' })
    // GuiMmsController emits it for the window that asked (tests/guiWindowConnection.test.ts); main sends it to that window.
    const asked = { profileId: 'profile', epoch: 1 }
    await act(async () => { bus.emit('window-local-only-refusal', { senderId: sender.id, binding: asked, refusal }) })
    expect(send).toHaveBeenCalledExactlyOnceWith('app:localOnlyRefusal', refusal)
    expect(toasts().some((text) => text.includes('This happens on Studio PC, not from here.'))).toBe(true)

    // The same refusal again soon after, as a read the window repeats, does not stack another.
    await act(async () => { bus.emit('window-local-only-refusal', { senderId: sender.id, binding: asked, refusal }) })
    expect(toasts().filter((text) => text.includes('Studio PC'))).toHaveLength(1)
    stop()
  })

  it('is not told to a window that switched profile since the call, or is switching now', async () => {
    const send = vi.fn()
    electron.windows.push({ isDestroyed: () => false, webContents: { id: sender.id, send } })
    const refusal = { node: NODE, name: 'Studio PC', method: 'files.root', message: 'This happens on Studio PC, not from here.' }
    const asked = { profileId: 'profile', epoch: 1 }
    for (const now of [{ profileId: 'other', epoch: 2 }, { profileId: 'profile', epoch: 2 }, null]) {
      windowBinding = now
      bus.emit('window-local-only-refusal', { senderId: sender.id, binding: asked, refusal })
    }
    expect(send).not.toHaveBeenCalled()
    windowBinding = asked
    bus.emit('window-local-only-refusal', { senderId: sender.id, binding: asked, refusal })
    expect(send).toHaveBeenCalledExactlyOnceWith('app:localOnlyRefusal', refusal)
  })

  it('shows once per action, and an action that shows its own failure takes the message’s place', async () => {
    await act(async () => root.render(createElement(ToastHost)))
    const refusal = { node: NODE, name: 'Studio PC', method: 'threads.purge', message: 'This happens on Studio PC, not from here.' }
    await act(async () => showLocalOnlyRefusal(refusal, 1_000))
    expect(toasts().filter((text) => text.includes('Studio PC'))).toHaveLength(1)
    // Closed, then refused again soon after (a read the window repeats): it does not come back at once.
    act(() => dismissToast())
    await act(async () => showLocalOnlyRefusal(refusal, 1_000 + LOCAL_ONLY_REPEAT_MS - 1))
    expect(toasts().filter((text) => text.includes('Studio PC'))).toEqual([])
    await act(async () => showLocalOnlyRefusal(refusal, 1_000 + LOCAL_ONLY_REPEAT_MS))
    expect(toasts().filter((text) => text.includes('Studio PC'))).toHaveLength(1)
    await act(async () => {
      await runWithToast('delete', async () => { throw { code: 'not_available_remotely', message: refusal.message, details: { node: NODE, name: 'Studio PC', method: 'threads.purge' } } })
    })
    expect(toasts().filter((text) => text.includes('Studio PC'))).toEqual([expect.stringContaining('Could not delete · This happens on Studio PC, not from here.')])
  })

  it('never replaces an action’s own toast, and counts it as shown', async () => {
    await act(async () => root.render(createElement(ToastHost)))
    const refusal = { node: NODE, name: 'Studio PC', method: 'threads.purge', message: 'This happens on Studio PC, not from here.' }
    const refused = async () => { throw { code: 'not_available_remotely', message: refusal.message, details: { node: NODE, name: 'Studio PC', method: 'threads.purge' } } }
    await act(async () => { await runWithToast('delete', refused, { retry: true }) })
    // The same refusal much later, while the action's toast is still on screen (hovered, or the window in the background).
    await act(async () => showLocalOnlyRefusal(refusal, Date.now() + LOCAL_ONLY_REPEAT_MS + 1))
    const shown = [...document.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]')].filter((node) => node.textContent?.includes('Studio PC'))
    expect(shown.map((node) => node.textContent)).toEqual([expect.stringContaining('Could not delete')])
    expect([...shown[0]!.querySelectorAll('button')].map((button) => button.textContent)).toContain('Retry')
    // Closed, then the same refusal soon after: the action's toast already said it.
    act(() => dismissToast())
    await act(async () => showLocalOnlyRefusal(refusal, Date.now() + 1))
    expect(toasts().filter((text) => text.includes('Studio PC'))).toEqual([])
  })
})
