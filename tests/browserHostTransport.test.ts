import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { BrowserHostTransport } from '../src/mms/browser/BrowserHostTransport'
import { registerBrowserHostMethods } from '../src/mms/browser/registerBrowserHostMethods'
import {
  BrowserHostClient,
  type BrowserHostHandler,
  type BrowserHostRequestContext
} from '../src/main/browser/BrowserHostClient'
import {
  BROWSER_HOST_CAPABILITY,
  BROWSER_HOST_CONNECTION_EVENT,
  BROWSER_HOST_INPUT_KEYS,
  BROWSER_HOST_MAX_FRAME_BYTES,
  BROWSER_HOST_MAX_INPUT_TEXT_LENGTH,
  BROWSER_HOST_MAX_PAGE_TEXT_CHARS,
  BROWSER_HOST_MAX_PENDING_REQUESTS,
  BROWSER_HOST_MAX_RESPONSE_BYTES,
  BROWSER_HOST_MAX_WHEEL_DELTA,
  BROWSER_HOST_METHODS,
  parseBrowserHostFrame,
  parseBrowserHostInput,
  parseBrowserHostLiveTab,
  parseBrowserHostPageSnapshot,
  type BrowserHostFrame,
  type BrowserHostInput,
  type BrowserHostLiveTab,
  type BrowserHostOpenTabParams
} from '../src/shared/browserHostTransport'
import { NativeBrowserHost } from '../src/main/browser/NativeBrowserHost'
import { classifyRoutedMethod } from '../src/shared/bridge/routed'
import { PROFILES_V1_CAPABILITY } from '../src/shared/profiles/types'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeTab(id: string, threadId: string, url = ''): BrowserHostLiveTab {
  return {
    id,
    url,
    title: url ? 'Example' : '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    documentVersion: 1,
    threadId,
    openedBy: 'agent',
    pageCount: 1
  }
}

// Minimal valid JPEG header bytes for transport payload tests.
const SAMPLE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64')

function makeFrame(tabId: string, threadId: string, documentVersion = 1, data = SAMPLE_JPEG_BASE64): BrowserHostFrame {
  return {
    tabId,
    threadId,
    documentVersion,
    mimeType: 'image/jpeg',
    data,
    width: 1024,
    height: 768
  }
}

function makeHandler(overrides: Partial<BrowserHostHandler> = {}): BrowserHostHandler {
  return {
    listTabs: () => [],
    openTab: (params) => makeTab('tab-default', params.threadId, params.url ?? ''),
    captureFrame: (params) => makeFrame(params.tabId, params.threadId),
    sendInput: (params) => ({
      tabId: params.tabId,
      threadId: params.threadId,
      documentVersion: params.documentVersion
    }),
    ...overrides
  }
}

describe('local MMS <-> Electron main browser host transport', () => {
  let root: string
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string
  let defaultProfileId: string

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-browser-host-')))
    home = join(root, 'home')
    mms = await MousseMainService.create({
      homeDir: home,
      repoRoot: root,
      headless: true,
    })
    ownerToken = 'fixture-browser-host-token'
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    defaultProfileId = mms.getInstallationHost()!.getDefaultProfileId()
  })

  afterEach(async () => {
    await server.stop()
    await mms.stop()
    rmSync(root, { recursive: true, force: true })
  })

  it('reconciles live tabs on connect, opens a hidden tab for an authorized thread, and never leaks or replays to observers', async () => {
    const thread = mms.threads.createThread('Browser work')
    const existing = makeTab('tab-existing', thread.id, 'https://example.test/start')
    const tabs: BrowserHostLiveTab[] = [existing]
    const calls: string[] = []

    const target = vi.fn()
    const handler = makeHandler({
      target,
      listTabs: (ctx) => {
        calls.push(`listTabs:${ctx.profileId}`)
        return [...tabs]
      },
      openTab: (params, ctx) => {
        calls.push(`openTab:${ctx.profileId}:${params.threadId}:${params.url ?? ''}`)
        const created = makeTab('tab-opened', params.threadId, params.url ?? '')
        tabs.push(created)
        return created
      }
    })

    // Observer GUI connection (like a renderer window: no BROWSER_HOST_CAPABILITY).
    const observer = new LocalMmsClient({
      homeDir: home,
      endpoint,
      ownerToken,
      clientType: 'gui',
      requestedCapabilities: [PROFILES_V1_CAPABILITY]
    })
    const observerConnectionEvents: unknown[] = []
    observer.onConnectionEvent((event) => observerConnectionEvents.push(event))

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler
    })

    try {
      await observer.connect()
      await observer.request('profiles.bind', { profile: defaultProfileId })
      const baseline = await observer.subscribe(0)

      const attached = await host.connect()
      expect(attached.profileId).toBe(defaultProfileId)
      expect(host.connected).toBe(true)

      const reconciled = await mms.browserHost.whenReconciled()
      expect(reconciled).toEqual([existing])

      const opened = await mms.browserHost.openTab(thread.id, { openedBy: 'agent', url: 'https://example.test/hidden' })
      expect(opened).toMatchObject({
        id: 'tab-opened',
        url: 'https://example.test/hidden',
        threadId: thread.id
      })
      expect((await mms.browserHost.listTabs()).map((tab) => tab.id)).toEqual(['tab-existing', 'tab-opened'])
      expect(calls).toEqual([
        `listTabs:${defaultProfileId}`,
        `openTab:${defaultProfileId}:${thread.id}:https://example.test/hidden`,
        `listTabs:${defaultProfileId}`
      ])

      await mms.agentBrowser.select({ threadId: thread.id, runId: 'agent' }, existing.id, new AbortController().signal)
      await vi.waitFor(() => expect(target).toHaveBeenCalledWith(defaultProfileId, thread.id, existing.id, undefined))
      mms.agentBrowser.runEnded('agent')

      // Neither connection events nor sequenced replay carry browser host traffic to observers.
      expect(observerConnectionEvents).toEqual([])
      const after = await observer.subscribe(baseline.sequence)
      expect(after.replay.filter((ev) => ev.type.startsWith('browser.'))).toEqual([])
    } finally {
      await host.disconnect()
      await observer.close()
    }
  })

  it("holds a workflow's page while the workflow waits for a person, and frees it when the workflow ends", async () => {
    const thread = mms.threads.createThread('Workflow', undefined, undefined, { started: true })
    const tabs: BrowserHostLiveTab[] = []
    const host = new BrowserHostClient({
      homeDir: home, endpoint, ownerToken, profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => [...tabs],
        openTab: (params) => {
          tabs.push(makeTab('tab-1', params.threadId, params.url))
          return tabs[0]!
        },
        readPage: ({ tabId, threadId }) => ({ tabId, threadId, documentVersion: 1, url: tabs[0]!.url, title: '', loading: false, text: '' })
      })
    })
    const { workflowDefinitions, workflowRuns, workflowTools } = mms.platform
    // A run's policy gives browser steps no capability today, so the app refuses them: this one may.
    const prepare = workflowTools.prepare.bind(workflowTools)
    vi.spyOn(workflowTools, 'prepare').mockImplementation((...run) => {
      const policy = prepare(...run)
      return { ...policy, allowedCapabilities: [...policy.allowedCapabilities ?? [], 'browser.session'] }
    })
    const id = randomUUID()
    const draft = workflowDefinitions.saveDraft({ bundle: { assets: [], manifest: {
      schemaVersion: 1, id, name: 'Page', slug: 'page', inputSchema: { type: 'object' }, outputSchema: {}, entryNodeId: 'start',
      permissions: { capabilities: ['browser.session', 'human.input'] },
      nodes: [
        { id: 'start', type: 'start', version: 1, config: {} },
        { id: 'page', type: 'browser-session', version: 1, config: { url: 'https://example.test/' } },
        { id: 'ask', type: 'ask-user', version: 1, config: { prompt: 'Go on?', answerSchema: { type: 'string' } } },
        { id: 'end', type: 'end', version: 1, config: {} }
      ],
      edges: [{ from: 'start', port: 'next', to: 'page' }, { from: 'page', port: 'success', to: 'ask' }, { from: 'ask', port: 'success', to: 'end' }]
    } } })
    const published = workflowDefinitions.publish({ definitionId: id, expectedDraftSemanticHash: draft.semanticHash, expectedHeadRevisionId: null })
    const owner = { profileId: mms.profileId, deferExecution: true }
    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      const { manifest: { runId } } = await workflowRuns.start(
        { profileId: mms.profileId, threadId: thread.id, definitionId: id, revisionId: published.head!.revisionId, requestId: randomUUID(), input: {} },
        { connectionId: 'window', source: 'gui', permissionMode: 'full' })
      const run = () => workflowRuns.runtime.get(runId, owner)
      await vi.waitFor(async () => expect((await run()).manifest).toMatchObject({ state: 'waiting-input' }), 5_000)
      const held = () => mms.browserHost.controls.get('tab-1')?.current
      expect(held()).toMatchObject({ kind: 'agent', runId })
      await workflowRuns.runtime.answer(runId, owner, { instanceKey: (await run()).pendingWaits![0]!.instanceKey, data: 'yes' })
      await vi.waitFor(async () => expect((await run()).manifest).toMatchObject({ state: 'succeeded' }), 5_000)
      await vi.waitFor(() => expect(held()).toMatchObject({ kind: 'idle' }))
    } finally {
      await host.disconnect()
    }
  })

  it('refuses unauthorized threads and non-web URLs before dispatching to the host', async () => {
    const validThread = mms.threads.createThread('Allowed')
    const botOwnedThread = mms.threads.ensureExecutionThread('bot-exec-1', 'Bot own', undefined, undefined, {
      botOwned: true
    })
    const remoteThread = mms.threads.createThread('Remote subagent', undefined, undefined, {
      runsOn: { computer: 'nod_other', threadId: 'remote-1' }
    })
    const archivedThread = mms.threads.createThread('Archived')
    mms.threads.setThreadArchived(archivedThread.id, true)

    let openCalls = 0
    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        openTab: (params) => {
          openCalls += 1
          return makeTab(`tab-${openCalls}`, params.threadId, params.url ?? '')
        }
      })
    })

    // Before a host connects, authorized thread fails with no_host (never spawns another browser).
    await expect(mms.browserHost.openTab(validThread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'no_host' })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      await expect(mms.browserHost.openTab('missing-thread', { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(mms.browserHost.openTab('nod_remote:t1', { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(mms.browserHost.openTab(botOwnedThread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(mms.browserHost.openTab(remoteThread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(mms.browserHost.openTab(archivedThread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(mms.browserHost.openTab(validThread.id, { openedBy: 'agent', url: 'file:///etc/passwd' })).rejects.toMatchObject({
        code: 'invalid_request'
      })
      await expect(mms.browserHost.openTab(validThread.id, { openedBy: 'agent', url: 'javascript:alert(1)' })).rejects.toMatchObject({
        code: 'invalid_request'
      })
      expect(openCalls).toBe(0)
    } finally {
      await host.disconnect()
    }
  })

  it('sends MMS session facts separately from the thread allowed to control each tab', async () => {
    const bot = mms.threads.ensureExecutionThread('bot-home', 'Home', undefined, undefined, { botOwned: true })
    const independent = mms.threads.createThread('Started for the owner')
    const lookup = vi.spyOn(mms.personalBots!, 'liveBotOfThread').mockImplementation(id => id === bot.id ? 'bot-a' : undefined)
    const received: BrowserHostOpenTabParams[] = []
    const host = new BrowserHostClient({
      homeDir: home, endpoint, ownerToken, profileId: defaultProfileId,
      handler: makeHandler({
        openTab: params => {
          received.push(params)
          return makeTab('tab-' + received.length, params.threadId)
        }
      })
    })
    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      await mms.browserHost.openTab(bot.id, { openedBy: 'agent' })
      await mms.browserHost.openTab(independent.id, { openedBy: 'agent' })
      expect(received).toEqual([
        {
          threadId: bot.id,
          session: { kind: 'bot', botId: 'bot-a' },
          openedBy: 'agent',
          downloadDir: expect.stringMatching(/bots[\\/]files[\\/]bot-a[\\/]downloads$/)
        },
        {
          threadId: independent.id,
          session: { kind: 'thread' },
          openedBy: 'agent',
          downloadDir: expect.stringMatching(new RegExp(`${independent.id}[\\\\/]downloads$`))
        }
      ])
    } finally {
      lookup.mockRestore()
      await host.disconnect()
    }
  })

  it('cancels pending mutations cleanly on disconnect and never replays them on reconnect', async () => {
    const thread = mms.threads.createThread('Disconnect safety')
    const inFlightGate = deferred<void>()
    let openAttempts = 0
    let listAttempts = 0
    let firstSignal: AbortSignal | undefined
    const enteredOpen = deferred<void>()
    const closed: string[] = []

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => {
          listAttempts += 1
          return [makeTab(`tab-live-${listAttempts}`, thread.id)]
        },
        openTab: async (params, ctx) => {
          openAttempts += 1
          if (openAttempts === 1) {
            firstSignal = ctx.signal
            enteredOpen.resolve()
            await inFlightGate.promise
          }
          return makeTab(`tab-new-${openAttempts}`, params.threadId, params.url ?? '')
        },
        closeTab: (params) => { closed.push(params.tabId) }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      const pendingOpen = mms.browserHost.openTab(thread.id, { openedBy: 'agent' })
      const pendingOpenExpectation = expect(pendingOpen).rejects.toMatchObject({ code: 'host_disconnected' })
      await enteredOpen.promise
      expect(mms.browserHost.pendingCount).toBe(1)

      await host.disconnect()
      await pendingOpenExpectation
      expect(firstSignal?.aborted).toBe(true)
      expect(mms.browserHost.attached).toBe(false)
      expect(mms.browserHost.pendingCount).toBe(0)

      // Release the abandoned first handler after disconnect: the tab it made anyway closes.
      inFlightGate.resolve()
      await vi.waitFor(() => expect(closed).toEqual(['tab-new-1']))

      // Reconnecting reconciles live tabs only and never replays the aborted openTab mutation.
      await host.connect()
      const reconciled = await mms.browserHost.whenReconciled()
      expect(reconciled.map((tab) => tab.id)).toEqual(['tab-live-2'])
      expect(openAttempts).toBe(1)
      expect(listAttempts).toBe(2)

      // A fresh explicit openTab works normally on the new session.
      const created = await mms.browserHost.openTab(thread.id, { openedBy: 'agent' })
      expect(created.id).toBe('tab-new-2')
      expect(openAttempts).toBe(2)
    } finally {
      inFlightGate.resolve()
      await host.disconnect()
    }
  })

  it('propagates caller AbortSignal cancellation to the host handler and bounds pending work', async () => {
    const thread = mms.threads.createThread('Cancel and bounds')
    const gates: Array<ReturnType<typeof deferred<void>>> = []
    const signals: AbortSignal[] = []
    const arrived: Array<ReturnType<typeof deferred<void>>> = []

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        openTab: async (params, ctx) => {
          const idx = gates.length
          const gate = deferred<void>()
          gates.push(gate)
          signals.push(ctx.signal)
          arrived[idx]?.resolve()
          await gate.promise
          return makeTab(`tab-${idx}`, params.threadId)
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      // 1. Caller cancellation via AbortSignal aborts host handler and frees slot.
      arrived[0] = deferred<void>()
      const callerAbort = new AbortController()
      const cancelledReq = mms.browserHost.openTab(thread.id, { openedBy: 'agent', signal: callerAbort.signal })
      await arrived[0].promise
      callerAbort.abort()

      await expect(cancelledReq).rejects.toMatchObject({ code: 'cancelled' })
      expect(mms.browserHost.pendingCount).toBe(0)
      await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true))
      // Late resolution of the cancelled handler is ignored cleanly.
      gates[0]!.resolve()
      await vi.waitFor(() => expect(host.inFlightCount).toBe(0))

      // 2. Bounded pending work: fill all BROWSER_HOST_MAX_PENDING_REQUESTS slots; next rejects with busy.
      const baseIndex = gates.length
      const pending: Array<Promise<BrowserHostLiveTab>> = []
      for (let i = 0; i < BROWSER_HOST_MAX_PENDING_REQUESTS; i++) {
        arrived[baseIndex + i] = deferred<void>()
        pending.push(mms.browserHost.openTab(thread.id, { openedBy: 'agent' }))
      }
      expect(mms.browserHost.pendingCount).toBe(BROWSER_HOST_MAX_PENDING_REQUESTS)
      await expect(mms.browserHost.openTab(thread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'busy' })

      // Wait until all admitted requests reach the host, then release them cleanly.
      await Promise.all(arrived.slice(baseIndex, baseIndex + BROWSER_HOST_MAX_PENDING_REQUESTS).map((d) => d.promise))
      for (let i = baseIndex; i < baseIndex + BROWSER_HOST_MAX_PENDING_REQUESTS; i++) {
        gates[i]!.resolve()
      }
      const results = await Promise.all(pending)
      expect(results).toHaveLength(BROWSER_HOST_MAX_PENDING_REQUESTS)
      expect(mms.browserHost.pendingCount).toBe(0)
    } finally {
      for (const gate of gates) gate.resolve()
      await host.disconnect()
    }
  })

  it('enforces local GUI capability, rejects remote/bridge/non-GUI callers, and isolates profiles across rebinds', async () => {
    // 1. Routed method classification keeps every browser.host.* method strictly local-only.
    for (const method of BROWSER_HOST_METHODS) {
      expect(classifyRoutedMethod(method)).toMatchObject({ kind: 'local' })
    }

    // 2. Non-GUI client requesting BROWSER_HOST_CAPABILITY is refused.
    const cli = new LocalMmsClient({
      homeDir: home,
      endpoint,
      ownerToken,
      clientType: 'cli',
      requestedCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY]
    })
    // 3. GUI client without BROWSER_HOST_CAPABILITY (e.g. renderer window connection) is refused.
    const windowClient = new LocalMmsClient({
      homeDir: home,
      endpoint,
      ownerToken,
      clientType: 'gui',
      requestedCapabilities: [PROFILES_V1_CAPABILITY]
    })
    // 4. Raw GUI host client to test profile rebind teardown directly.
    const rebindClient = new LocalMmsClient({
      homeDir: home,
      endpoint,
      ownerToken,
      clientType: 'gui',
      requestedCapabilities: [PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY]
    })

    // 5. Bridge/routed caller context is refused directly at domain registration.
    const isolatedDomains = new DomainHandlerRegistry()
    const unitTransport = new BrowserHostTransport({
      profileId: defaultProfileId,
      authorizeThread: () => null
    })
    const unsub = registerBrowserHostMethods(isolatedDomains, () => unitTransport)
    try {
      await expect(
        isolatedDomains.dispatch(
          {
            mms,
            ownerToken,
            globalSequence: () => 0,
            emitEvent: () => undefined,
            connection: {
              id: 'bridge-conn',
              clientType: 'gui',
              binding: { profileId: defaultProfileId, epoch: 1 },
              capabilities: new Set([PROFILES_V1_CAPABILITY, BROWSER_HOST_CAPABILITY]),
              lifetime: new AbortController().signal,
              emitConnectionEvent: async () => undefined,
              bridgeCaller: { node: 'nod_other', user: 'usr_1', maxPermissionMode: 'default' }
            }
          } as never,
          'browser.host.attach',
          {}
        )
      ).rejects.toMatchObject({ code: 'forbidden' })
    } finally {
      unsub()
      unitTransport.shutdown()
    }

    let hostA: BrowserHostClient | null = null
    let hostB: BrowserHostClient | null = null
    try {
      await Promise.all([cli.connect(), windowClient.connect(), rebindClient.connect()])
      await cli.request('profiles.bind', { profile: defaultProfileId })
      await windowClient.request('profiles.bind', { profile: defaultProfileId })

      await expect(cli.request('browser.host.attach', {})).rejects.toMatchObject({ code: 'capability_required' })
      await expect(windowClient.request('browser.host.attach', {})).rejects.toMatchObject({
        code: 'capability_required'
      })

      // Create a second active profile to verify strict per-profile isolation and rebind detachment.
      const { profile: secondProfile } = await windowClient.request<{ profile: { id: string } }>('profiles.create', {
        displayName: 'Work'
      })
      const secondServices = await mms.getProfileServices(secondProfile.id)
      const threadA = mms.threads.createThread('Profile A thread')
      const threadB = secondServices.threads.createThread('Profile B thread')

      // Attach on profile A, then switch the same socket to profile B -> profile A detaches & cancels pending work.
      await rebindClient.request('profiles.bind', { profile: defaultProfileId })
      await rebindClient.request('browser.host.attach', {})
      expect(mms.browserHost.attached).toBe(true)
      const pendingBeforeRebind = expect(mms.browserHost.openTab(threadA.id, { openedBy: 'agent' })).rejects.toMatchObject({
        code: 'host_disconnected'
      })
      await rebindClient.request('profiles.bind', { profile: secondProfile.id })
      await pendingBeforeRebind
      expect(mms.browserHost.attached).toBe(false)

      // Separate host clients for profile A and profile B stay isolated.
      hostA = new BrowserHostClient({
        homeDir: home,
        endpoint,
        ownerToken,
        profileId: defaultProfileId,
        handler: makeHandler({
          listTabs: () => [makeTab('tab-a', threadA.id)],
          openTab: (params) => makeTab(`a-${params.threadId}`, params.threadId)
        })
      })
      hostB = new BrowserHostClient({
        homeDir: home,
        endpoint,
        ownerToken,
        profileId: secondProfile.id,
        handler: makeHandler({
          listTabs: () => [makeTab('tab-b', threadB.id)],
          openTab: (params) => makeTab(`b-${params.threadId}`, params.threadId)
        })
      })
      await Promise.all([hostA.connect(), hostB.connect()])
      await Promise.all([mms.browserHost.whenReconciled(), secondServices.browserHost.whenReconciled()])

      // Profile A cannot open a tab for Profile B's thread, and vice versa.
      await expect(mms.browserHost.openTab(threadB.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(secondServices.browserHost.openTab(threadA.id, { openedBy: 'agent' })).rejects.toMatchObject({
        code: 'unauthorized_thread'
      })

      const tabA = await mms.browserHost.openTab(threadA.id, { openedBy: 'agent' })
      const tabB = await secondServices.browserHost.openTab(threadB.id, { openedBy: 'agent' })
      expect(tabA.id).toBe(`a-${threadA.id}`)
      expect(tabB.id).toBe(`b-${threadB.id}`)
    } finally {
      await Promise.all([
        hostA?.disconnect(),
        hostB?.disconnect(),
        cli.close(),
        windowClient.close(),
        rebindClient.close()
      ])
    }
  })

  it('deduplicates duplicate requestIds and bounds client-side concurrency', async () => {
    // Exercise client-side deduplication and concurrency limit against a real server + raw emission check.
    const thread = mms.threads.createThread('Client bounds')
    const gate = deferred<void>()
    const entered = deferred<void>()
    let openCount = 0

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      maxConcurrentRequests: 1,
      handler: makeHandler({
        openTab: async (params: BrowserHostOpenTabParams, _ctx: BrowserHostRequestContext) => {
          openCount += 1
          entered.resolve()
          await gate.promise
          return makeTab(`tab-${openCount}`, params.threadId)
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      const first = mms.browserHost.openTab(thread.id, { openedBy: 'agent' })
      await entered.promise

      // Second concurrent request exceeds client's maxConcurrentRequests=1 -> host responds busy without running handler.
      await expect(mms.browserHost.openTab(thread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'busy' })
      expect(openCount).toBe(1)

      gate.resolve()
      await expect(first).resolves.toMatchObject({ id: 'tab-1' })
      expect(host.inFlightCount).toBe(0)
    } finally {
      gate.resolve()
      await host.disconnect()
    }
  })

  it('times out a hung host request, cancels it on the host, and ignores a late response', async () => {
    const thread = mms.threads.createThread('Timeout test')
    const gate = deferred<void>()
    const entered = deferred<void>()
    let handlerSignal: AbortSignal | undefined

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        openTab: async (params, ctx) => {
          handlerSignal = ctx.signal
          entered.resolve()
          await gate.promise
          return makeTab('late-tab', params.threadId)
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      const timedOut = mms.browserHost.openTab(thread.id, { openedBy: 'agent', timeoutMs: 80 })
      await entered.promise
      await expect(timedOut).rejects.toMatchObject({ code: 'timeout' })
      expect(mms.browserHost.pendingCount).toBe(0)
      await vi.waitFor(() => expect(handlerSignal?.aborted).toBe(true))

      gate.resolve()
      await vi.waitFor(() => expect(host.inFlightCount).toBe(0))
      expect(await mms.browserHost.listTabs()).toEqual([])
    } finally {
      gate.resolve()
      await host.disconnect()
    }
  })

  it('handles an abrupt socket drop without replaying in-flight mutations', async () => {
    const thread = mms.threads.createThread('Abrupt drop')
    const gate = deferred<void>()
    const entered = deferred<void>()
    const disconnected = deferred<Error>()
    let openCalls = 0
    let signal: AbortSignal | undefined

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      onDisconnected: (error) => disconnected.resolve(error),
      handler: makeHandler({
        openTab: async (params, ctx) => {
          openCalls += 1
          signal = ctx.signal
          entered.resolve()
          await gate.promise
          return makeTab(`tab-${openCalls}`, params.threadId)
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      const pendingOpen = mms.browserHost.openTab(thread.id, { openedBy: 'agent' })
      const pendingOpenExpectation = expect(pendingOpen).rejects.toMatchObject({ code: 'host_disconnected' })
      await entered.promise

      // Force-stop the server to simulate an abrupt local connection drop.
      await server.stop()

      await pendingOpenExpectation
      await disconnected.promise
      expect(signal?.aborted).toBe(true)
      expect(host.connected).toBe(false)
      expect(mms.browserHost.attached).toBe(false)
      expect(mms.browserHost.pendingCount).toBe(0)
      expect(openCalls).toBe(1)
    } finally {
      gate.resolve()
      await host.disconnect()
    }
  })
  it('deduplicates duplicate requestIds on the client and rejects a wrong-owner openTab response on MMS', async () => {
    const thread = mms.threads.createThread('Owner check')
    const otherThread = mms.threads.createThread('Other thread')

    // 1. Host returns a tab claiming the wrong threadId -> rejected without accepting the tab.
    const misbehavingHost = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        openTab: () => makeTab('tab-wrong-owner', otherThread.id)
      })
    })
    try {
      await misbehavingHost.connect()
      await mms.browserHost.whenReconciled()
      await expect(mms.browserHost.openTab(thread.id, { openedBy: 'agent' })).rejects.toMatchObject({ code: 'host_error' })
      expect(await mms.browserHost.listTabs()).toEqual([])
    } finally {
      await misbehavingHost.disconnect()
    }

    // 2. Duplicate requestId delivered to BrowserHostClient never invokes openTab twice.
    let openCount = 0
    const firstDone = deferred<void>()
    const dedupHost = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        openTab: (params) => {
          openCount += 1
          firstDone.resolve()
          return makeTab(`tab-dedup-${openCount}`, params.threadId)
        }
      })
    })
    const fakeServer = new BrowserHostTransport({
      profileId: defaultProfileId,
      authorizeThread: () => ({ id: thread.id })
    })
    try {
      const attached = await dedupHost.connect()
      await mms.browserHost.whenReconciled()
      const duplicateFrame = {
        kind: 'connection_event' as const,
        type: BROWSER_HOST_CONNECTION_EVENT,
        profileId: attached.profileId,
        profileEpoch: attached.profileEpoch,
        data: {
          kind: 'request' as const,
          hostSessionId: attached.hostSessionId,
          requestId: 'br_duplicate_req_1234',
          op: 'openTab' as const,
          params: { threadId: thread.id, session: { kind: 'thread' }, openedBy: 'agent' }
        }
      }
      // Deliver the same requestId twice to the attached client's connection event handler.
      const internal = dedupHost as unknown as {
        session: { binding: { profileId: string; epoch: number } } | null
        handleConnectionEvent: (session: unknown, event: typeof duplicateFrame) => void
      }
      internal.handleConnectionEvent(internal.session, duplicateFrame)
      internal.handleConnectionEvent(internal.session, duplicateFrame)
      await firstDone.promise
      await vi.waitFor(() => expect(dedupHost.inFlightCount).toBe(0))
      expect(openCount).toBe(1)
    } finally {
      fakeServer.shutdown()
      await dedupHost.disconnect()
    }
  })

  it('captures one fresh frame on demand with one-in-flight-per-tab, cancellation, timeouts, and size bounds', async () => {
    const thread = mms.threads.createThread('Frame capture')
    const otherThread = mms.threads.createThread('Other frame thread')
    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const arrived = new Map<string, ReturnType<typeof deferred<void>>>()
    const signals = new Map<string, AbortSignal>()
    let captureCalls = 0
    let customResponse: ((tabId: string, threadId: string) => BrowserHostFrame) | null = null
    let oversizeList = false

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => {
          if (!oversizeList) return []
          // 120 tabs * ~2.5 KiB URL > BROWSER_HOST_MAX_RESPONSE_BYTES (256 KiB), still < frame response cap (460 KiB).
          const longUrl = 'https://example.test/' + 'a'.repeat(2500)
          return Array.from({ length: 120 }, (_, i) => makeTab(`tab-${i}`, thread.id, longUrl))
        },
        captureFrame: async (params, ctx) => {
          const version = ++captureCalls
          signals.set(params.tabId, ctx.signal)
          arrived.get(params.tabId)?.resolve()
          const gate = gates.get(params.tabId)
          if (gate) await gate.promise
          if (customResponse) return customResponse(params.tabId, params.threadId)
          return makeFrame(params.tabId, params.threadId, version)
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      // No automatic capture or local streaming on connect.
      expect(captureCalls).toBe(0)

      // 1. Unauthorized thread and invalid tabId rejected before reaching the host.
      await expect(mms.browserHost.captureFrame('missing-thread', 'tab-1')).rejects.toMatchObject({
        code: 'unauthorized_thread'
      })
      await expect(mms.browserHost.captureFrame(thread.id, '')).rejects.toMatchObject({ code: 'invalid_request' })
      expect(captureCalls).toBe(0)

      // 2. One in flight per tab; a different tab captures concurrently.
      const tab1Gate = deferred<void>()
      const tab1Arrived = deferred<void>()
      gates.set('tab-1', tab1Gate)
      arrived.set('tab-1', tab1Arrived)

      const first = mms.browserHost.captureFrame(thread.id, 'tab-1')
      await tab1Arrived.promise
      await expect(mms.browserHost.captureFrame(thread.id, 'tab-1')).rejects.toMatchObject({ code: 'busy' })
      expect(captureCalls).toBe(1)

      const secondTab = await mms.browserHost.captureFrame(thread.id, 'tab-2')
      expect(secondTab).toMatchObject({
        tabId: 'tab-2',
        threadId: thread.id,
        documentVersion: 2,
        mimeType: 'image/jpeg',
        width: 1024,
        height: 768
      })

      tab1Gate.resolve()
      const firstResult = await first
      expect(firstResult).toMatchObject({ tabId: 'tab-1', threadId: thread.id, documentVersion: 1 })
      gates.delete('tab-1')
      arrived.delete('tab-1')

      // 3. Cancellation aborts host handler and frees the per-tab slot.
      const cancelGate = deferred<void>()
      const cancelArrived = deferred<void>()
      gates.set('tab-1', cancelGate)
      arrived.set('tab-1', cancelArrived)
      const abort = new AbortController()
      const cancelled = mms.browserHost.captureFrame(thread.id, 'tab-1', { signal: abort.signal })
      await cancelArrived.promise
      abort.abort()
      await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
      await vi.waitFor(() => expect(signals.get('tab-1')?.aborted).toBe(true))
      cancelGate.resolve()
      gates.delete('tab-1')
      arrived.delete('tab-1')
      await vi.waitFor(() => expect(host.inFlightCount).toBe(0))

      // 4. Timeout cancels the host capture cleanly.
      const timeoutGate = deferred<void>()
      const timeoutArrived = deferred<void>()
      gates.set('tab-1', timeoutGate)
      arrived.set('tab-1', timeoutArrived)
      const timedOut = mms.browserHost.captureFrame(thread.id, 'tab-1', { timeoutMs: 60 })
      await timeoutArrived.promise
      await expect(timedOut).rejects.toMatchObject({ code: 'timeout' })
      await vi.waitFor(() => expect(signals.get('tab-1')?.aborted).toBe(true))
      timeoutGate.resolve()
      gates.delete('tab-1')
      arrived.delete('tab-1')
      await vi.waitFor(() => expect(host.inFlightCount).toBe(0))

      // 5. Rejects oversized image bytes, invalid magic bytes, and wrong-thread frame responses promptly.
      const oversizedJpeg = Buffer.alloc(BROWSER_HOST_MAX_FRAME_BYTES + 16, 0xaa)
      oversizedJpeg[0] = 0xff
      oversizedJpeg[1] = 0xd8
      oversizedJpeg[2] = 0xff
      customResponse = (tabId, threadId) => makeFrame(tabId, threadId, 1, oversizedJpeg.toString('base64'))
      await expect(mms.browserHost.captureFrame(thread.id, 'tab-1')).rejects.toMatchObject({ code: 'host_error' })

      customResponse = (tabId, threadId) => makeFrame(tabId, threadId, 1, Buffer.from('not-a-jpeg').toString('base64'))
      await expect(mms.browserHost.captureFrame(thread.id, 'tab-1')).rejects.toMatchObject({ code: 'host_error' })

      customResponse = (tabId) => makeFrame(tabId, otherThread.id, 1)
      await expect(mms.browserHost.captureFrame(thread.id, 'tab-1')).rejects.toMatchObject({ code: 'host_error' })

      customResponse = (_tabId, threadId) => makeFrame('tab-other', threadId, 1)
      await expect(mms.browserHost.captureFrame(thread.id, 'tab-1')).rejects.toMatchObject({ code: 'host_error' })
      customResponse = null

      // 6. Non-frame ops still enforce BROWSER_HOST_MAX_RESPONSE_BYTES (256 KiB).
      oversizeList = true
      expect(BROWSER_HOST_MAX_RESPONSE_BYTES).toBe(256 * 1024)
      await expect(mms.browserHost.listTabs()).rejects.toMatchObject({ code: 'host_error' })
    } finally {
      for (const gate of gates.values()) gate.resolve()
      await host.disconnect()
    }
  })

  it('checks exact profile and thread in NativeBrowserHost.background.captureFrame before touching the view', async () => {
    let captureCalls = 0
    const fakeTabs = {
      open: () => 'tab-1',
      info: () => makeTab('tab-1', 'thread-a'),
      ownerOf: (id: string) =>
        id === 'tab-1' ? { profileId: 'profile-a', threadId: 'thread-a', session: { kind: 'thread' as const } } : undefined,
      documentVersion: () => 1,
      pageCount: () => 1,
      pendingUrl: () => undefined,
      mountOf: () => ({ kind: 'hidden' }),
      capture: async () => {
        captureCalls += 1
        throw new Error('should not touch view for mismatched owner')
      },
      dispose: () => undefined
    }
    const host = new NativeBrowserHost({
      window: () => null,
      profileOf: () => null,
      thread: async () => null,
      createTabs: () => fakeTabs as never
    })
    // Instantiate registry by opening one tab for profile-a / thread-a.
    host.background.openTab(
      { threadId: 'thread-a', session: { kind: 'thread' }, openedBy: 'agent' },
      { profileId: 'profile-a', requestId: 'br_init_1234', signal: new AbortController().signal }
    )
    await expect(
      host.background.captureFrame(
        { threadId: 'thread-b', tabId: 'tab-1' },
        { profileId: 'profile-a', requestId: 'br_wrong_thread', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(
      host.background.captureFrame(
        { threadId: 'thread-a', tabId: 'tab-1' },
        { profileId: 'profile-b', requestId: 'br_wrong_profile', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'unauthorized_thread' })
    expect(captureCalls).toBe(0)
    host.dispose()
  })

  it('parses narrow BrowserHostInput strictly and rejects invalid shapes', () => {
    expect(parseBrowserHostInput({ kind: 'click', x: 0, y: 1 })).toEqual({ kind: 'click', x: 0, y: 1 })
    expect(parseBrowserHostInput({ kind: 'click', x: 0.25, y: 0.75 })).toEqual({ kind: 'click', x: 0.25, y: 0.75 })
    expect(
      parseBrowserHostInput({ kind: 'wheel', x: 0.5, y: 0.5, deltaX: -120, deltaY: BROWSER_HOST_MAX_WHEEL_DELTA })
    ).toEqual({ kind: 'wheel', x: 0.5, y: 0.5, deltaX: -120, deltaY: BROWSER_HOST_MAX_WHEEL_DELTA })
    expect(parseBrowserHostInput({ kind: 'text', text: 'a'.repeat(BROWSER_HOST_MAX_INPUT_TEXT_LENGTH) })).toEqual({
      kind: 'text',
      text: 'a'.repeat(BROWSER_HOST_MAX_INPUT_TEXT_LENGTH)
    })
    for (const key of BROWSER_HOST_INPUT_KEYS) {
      expect(parseBrowserHostInput({ kind: 'key', key })).toEqual({ kind: 'key', key })
    }

    const invalid: unknown[] = [
      null,
      'click',
      [],
      { kind: 'click', x: -0.01, y: 0.5 },
      { kind: 'click', x: 1.01, y: 0.5 },
      { kind: 'click', x: Number.NaN, y: 0.5 },
      { kind: 'click', x: Number.POSITIVE_INFINITY, y: 0.5 },
      { kind: 'click', x: 0.5, y: 0.5, extra: true },
      { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 1.5, deltaY: 0 },
      { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: BROWSER_HOST_MAX_WHEEL_DELTA + 1 },
      { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: -(BROWSER_HOST_MAX_WHEEL_DELTA + 1) },
      { kind: 'text', text: '' },
      { kind: 'text', text: 'a'.repeat(BROWSER_HOST_MAX_INPUT_TEXT_LENGTH + 1) },
      { kind: 'key', key: 'a' },
      { kind: 'key', key: 'Control' },
      { kind: 'key', key: 'F12' },
      { kind: 'script', code: 'alert(1)' }
    ]
    for (const sample of invalid) {
      expect(parseBrowserHostInput(sample), JSON.stringify(sample)).toBeNull()
    }
  })

  it('sends typed input with authorization, per-tab serialization, cancellation, no replay, and main-side checks', async () => {
    const thread = mms.threads.createThread('Input transport')
    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const arrived = new Map<string, ReturnType<typeof deferred<void>>>()
    const signals = new Map<string, AbortSignal>()
    const received: Array<{ tabId: string; documentVersion: number; input: BrowserHostInput }> = []

    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        sendInput: async (params, ctx) => {
          received.push({ tabId: params.tabId, documentVersion: params.documentVersion, input: params.input })
          signals.set(params.tabId, ctx.signal)
          arrived.get(params.tabId)?.resolve()
          const gate = gates.get(params.tabId)
          if (gate) await gate.promise
          return { tabId: params.tabId, threadId: params.threadId, documentVersion: params.documentVersion }
        }
      })
    })

    try {
      await host.connect()
      await mms.browserHost.whenReconciled()

      // 1. Invalid inputs, bad documentVersion, and unauthorized thread fail before reaching host.
      await expect(
        mms.browserHost.sendInput('missing-thread', 'tab-1', 1, { kind: 'key', key: 'Enter' })
      ).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(
        mms.browserHost.sendInput(thread.id, '', 1, { kind: 'key', key: 'Enter' })
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        mms.browserHost.sendInput(thread.id, 'tab-1', 0, { kind: 'key', key: 'Enter' })
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        mms.browserHost.sendInput(thread.id, 'tab-1', 1, { kind: 'text', text: '' })
      ).rejects.toMatchObject({ code: 'invalid_request' })
      expect(received).toEqual([])

      // 2. Per-tab exclusivity: concurrent input on same tab rejects busy; other tab runs concurrently.
      const gate1 = deferred<void>()
      const arrived1 = deferred<void>()
      gates.set('tab-1', gate1)
      arrived.set('tab-1', arrived1)
      const first = mms.browserHost.sendInput(thread.id, 'tab-1', 3, { kind: 'click', x: 0.2, y: 0.4 })
      await arrived1.promise
      await expect(
        mms.browserHost.sendInput(thread.id, 'tab-1', 3, { kind: 'text', text: 'overlap' })
      ).rejects.toMatchObject({ code: 'busy' })

      const other = await mms.browserHost.sendInput(thread.id, 'tab-2', 2, { kind: 'key', key: 'Tab' })
      expect(other).toEqual({ tabId: 'tab-2', threadId: thread.id, documentVersion: 2 })

      gate1.resolve()
      await expect(first).resolves.toEqual({ tabId: 'tab-1', threadId: thread.id, documentVersion: 3 })
      gates.delete('tab-1')
      arrived.delete('tab-1')

      // 3. Caller cancellation aborts host handler and frees the per-tab slot.
      const cancelGate = deferred<void>()
      const cancelArrived = deferred<void>()
      gates.set('tab-1', cancelGate)
      arrived.set('tab-1', cancelArrived)
      const abort = new AbortController()
      const cancelled = mms.browserHost.sendInput(
        thread.id,
        'tab-1',
        3,
        { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 120 },
        { signal: abort.signal }
      )
      await cancelArrived.promise
      abort.abort()
      await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
      await vi.waitFor(() => expect(signals.get('tab-1')?.aborted).toBe(true))
      cancelGate.resolve()
      gates.delete('tab-1')
      arrived.delete('tab-1')
      await vi.waitFor(() => expect(host.inFlightCount).toBe(0))

      // 4. Disconnect rejects pending input cleanly and reconnect never replays it.
      const dropGate = deferred<void>()
      const dropArrived = deferred<void>()
      gates.set('tab-1', dropGate)
      arrived.set('tab-1', dropArrived)
      const beforeDropCount = received.length
      const pendingDrop = expect(
        mms.browserHost.sendInput(thread.id, 'tab-1', 3, { kind: 'text', text: 'no-replay' })
      ).rejects.toMatchObject({ code: 'host_disconnected' })
      await dropArrived.promise
      await host.disconnect()
      await pendingDrop
      expect(signals.get('tab-1')?.aborted).toBe(true)
      dropGate.resolve()
      gates.delete('tab-1')
      arrived.delete('tab-1')

      await host.connect()
      await mms.browserHost.whenReconciled()
      expect(received).toHaveLength(beforeDropCount + 1)
    } finally {
      for (const gate of gates.values()) gate.resolve()
      await host.disconnect()
    }

    // 5. NativeBrowserHost.background.sendInput rejects wrong profile, wrong thread, and stale version before touching the view.
    let inputCalls = 0
    const fakeTabs = {
      open: () => 'tab-1',
      info: () => makeTab('tab-1', 'thread-a'),
      ownerOf: (id: string) =>
        id === 'tab-1' ? { profileId: 'profile-a', threadId: 'thread-a', session: { kind: 'thread' as const } } : undefined,
      documentVersion: () => 5,
      pageCount: () => 1,
      pendingUrl: () => undefined,
      mountOf: () => ({ kind: 'hidden' }),
      input: async () => {
        inputCalls += 1
        throw new Error('should not touch view on mismatch or stale version')
      },
      dispose: () => undefined
    }
    const nativeHost = new NativeBrowserHost({
      window: () => null,
      profileOf: () => null,
      thread: async () => null,
      createTabs: () => fakeTabs as never
    })
    nativeHost.background.openTab(
      { threadId: 'thread-a', session: { kind: 'thread' }, openedBy: 'agent' },
      { profileId: 'profile-a', requestId: 'br_init_input', signal: new AbortController().signal }
    )
    await expect(
      nativeHost.background.sendInput(
        { threadId: 'thread-b', tabId: 'tab-1', documentVersion: 5, input: { kind: 'key', key: 'Enter' } },
        { profileId: 'profile-a', requestId: 'br_bad_thread', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(
      nativeHost.background.sendInput(
        { threadId: 'thread-a', tabId: 'tab-1', documentVersion: 5, input: { kind: 'key', key: 'Enter' } },
        { profileId: 'profile-b', requestId: 'br_bad_profile', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(
      nativeHost.background.sendInput(
        { threadId: 'thread-a', tabId: 'tab-1', documentVersion: 4, input: { kind: 'key', key: 'Enter' } },
        { profileId: 'profile-a', requestId: 'br_stale_ver', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'stale_document' })
    expect(inputCalls).toBe(0)
    nativeHost.dispose()
  })

  it('fills BotSummary.browser with the bot tab title, host only, and active ask, and clears on close/disconnect', async () => {
    const bot = mms.threads.ensureExecutionThread('bot-home-summary', 'Home', undefined, undefined, { botOwned: true })
    const lookup = vi.spyOn(mms.personalBots!, 'liveBotOfThread').mockImplementation((id) => (id === bot.id ? 'bot-sum' : undefined))
    const live: BrowserHostLiveTab[] = []
    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => live,
        openTab: (params) => {
          const tab: BrowserHostLiveTab = {
            ...makeTab('tab-sum-1', params.threadId),
            title: 'Monthly Statement',
            url: params.url ?? ''
          }
          live.push(tab)
          return tab
        },
        closeTab: (params) => {
          const index = live.findIndex((t) => t.id === params.tabId)
          if (index >= 0) live.splice(index, 1)
        }
      })
    })
    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      expect(mms.personalBots!.browserTabSummary('bot-sum')).toBeUndefined()

      await mms.browserHost.openTab(bot.id, { openedBy: 'agent', url: 'https://bank.example.com/statements/2026-12?token=secret' })
      expect(mms.personalBots!.browserTabSummary('bot-sum')).toEqual({
        title: 'Monthly Statement',
        site: 'bank.example.com'
      })

      const control = mms.browserHost.controls.observe('tab-sum-1', 1)
      control.claim('run-sum')
      control.ask('run-sum', 'Approve 2FA tap')
      expect(mms.personalBots!.browserTabSummary('bot-sum')).toEqual({
        title: 'Monthly Statement',
        site: 'bank.example.com',
        asks: 'Approve 2FA tap'
      })

      await mms.browserHost.closeTab(bot.id, 'tab-sum-1')
      expect(mms.personalBots!.browserTabSummary('bot-sum')).toBeUndefined()

      await mms.browserHost.openTab(bot.id, { openedBy: 'agent', url: 'https://bank.example.com/home' })
      expect(mms.personalBots!.browserTabSummary('bot-sum')?.site).toBe('bank.example.com')
      await host.disconnect()
      expect(mms.personalBots!.browserTabSummary('bot-sum')).toBeUndefined()
    } finally {
      lookup.mockRestore()
      await host.disconnect().catch(() => {})
    }
  })

  it("gives a thread's agent the tab a person used there when that person writes to it, never when an agent or a schedule does", async () => {
    const thread = mms.threads.createThread('Browser work')
    const message = { id: 'm-1', role: 'user', content: 'Do this here', timestamp: '2026-12-23T00:00:00.000Z' }
    const written = (over: object = {}, threadId = thread.id) => mms.orchestrator.emit('thread-message', { threadId, message: { ...message, ...over } })
    const control = mms.browserHost.controls.observe('tab-1', 1)
    const cached = vi.spyOn(mms.browserHost, 'cachedTabs').mockReturnValue([makeTab('tab-1', thread.id)])
    try {
      control.takeOver(new AbortController().signal, control.current.epoch)
      written({ origin: { kind: 'agent', threadId: 'other' } })
      written({ scheduled: { jobId: 'job-1' } })
      written({ role: 'assistant' })
      written({}, 'another-thread')
      expect(control.current.kind).toBe('human')
      written()
      expect(control.current.kind).toBe('idle')
      expect(control.page.touched).toBe(true)
    } finally {
      cached.mockRestore()
    }
  })

  it('waits for pending setPageSize restoration before capturing a frame so observe after hand-back sees desktop layout', async () => {
    const thread = mms.threads.createThread('Page fit', undefined, undefined, { started: true })
    const order: string[] = []
    const restoreGate = deferred()
    const host = new BrowserHostClient({
      homeDir: home,
      endpoint,
      ownerToken,
      profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => [makeTab('tab-fit-1', thread.id)],
        setPageSize: async (params) => {
          order.push(params.page ? `size:${params.page.width}x${params.page.height}@${params.page.scale}` : 'size:start-null')
          if (params.page === null) await restoreGate.promise
          order.push(params.page ? 'size:done-phone' : 'size:done-null')
        },
        captureFrame: () => {
          order.push('capture')
          return makeFrame('tab-fit-1', thread.id)
        }
      })
    })
    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      await mms.browserHost.setPageSize(thread.id, 'tab-fit-1', { width: 390, height: 700, scale: 2 })
      const restoring = mms.browserHost.setPageSize(thread.id, 'tab-fit-1', null)
      const capturing = mms.browserHost.captureFrame(thread.id, 'tab-fit-1')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(order).toEqual(['size:390x700@2', 'size:done-phone', 'size:start-null'])
      restoreGate.resolve()
      await Promise.all([restoring, capturing])
      expect(order).toEqual(['size:390x700@2', 'size:done-phone', 'size:start-null', 'size:done-null', 'capture'])
    } finally {
      await host.disconnect().catch(() => {})
    }
  })

  it('validates pendingUrl, bounded page text, and enforces thread authorization on readPage', async () => {
    const validTab = makeTab('tab-1', 'thread-a', 'https://example.test/start')
    expect(parseBrowserHostLiveTab({ ...validTab, pendingUrl: 'https://example.test/next' })).toMatchObject({
      pendingUrl: 'https://example.test/next'
    })
    expect(parseBrowserHostLiveTab({ ...validTab, pendingUrl: 'javascript:alert(1)' })).toBeNull()

    const validFrame = makeFrame('tab-1', 'thread-a', 1)
    expect(parseBrowserHostFrame({ ...validFrame, url: 'https://example.test/next', title: 'Next', text: 'Visible', textTruncated: false, loading: true, pendingUrl: 'https://example.test/pending' })).toMatchObject({
      url: 'https://example.test/next',
      title: 'Next',
      text: 'Visible',
      textTruncated: false,
      loading: true,
      pendingUrl: 'https://example.test/pending'
    })
    expect(parseBrowserHostFrame({ ...validFrame, url: 'javascript:alert(1)' })).toBeNull()
    expect(parseBrowserHostFrame({ ...validFrame, text: 'x'.repeat(BROWSER_HOST_MAX_PAGE_TEXT_CHARS + 1) })).toBeNull()

    expect(parseBrowserHostPageSnapshot({
      tabId: 'tab-1', threadId: 'thread-a', documentVersion: 1,
      url: 'https://example.test/start', pendingUrl: 'https://example.test/next',
      title: 'Start', loading: true, text: 'Hello', textTruncated: false
    })).toMatchObject({ text: 'Hello', pendingUrl: 'https://example.test/next', loading: true })
    expect(parseBrowserHostPageSnapshot({
      tabId: 'tab-1', threadId: 'thread-a', documentVersion: 1,
      url: 'https://example.test/start', title: 'Start', loading: false, text: 'Hello',
      viewport: { width: 100, height: 100 }
    })).toBeNull()
    expect(parseBrowserHostPageSnapshot({
      tabId: 'tab-1', threadId: 'thread-a', documentVersion: 1,
      url: 'file:///etc/passwd', title: '', loading: false, text: 'no'
    })).toBeNull()

    const thread = mms.threads.createThread('Read page')
    const otherThread = mms.threads.createThread('Other thread')
    const seenObserve: Array<boolean | undefined> = []
    const host = new BrowserHostClient({
      homeDir: home, endpoint, ownerToken, profileId: defaultProfileId,
      handler: makeHandler({
        listTabs: () => [makeTab('tab-read-1', thread.id, 'https://example.test/page')],
        captureFrame: (params) => {
          seenObserve.push(params.observe)
          return makeFrame(params.tabId, params.threadId)
        },
        readPage: (params) => {
          if (params.threadId !== thread.id) throw new Error('wrong thread')
          return {
            tabId: params.tabId, threadId: params.threadId, documentVersion: 1,
            url: 'https://example.test/page', title: 'Page', loading: false, text: 'Bounded visible text'
          }
        }
      })
    })
    try {
      await host.connect()
      await mms.browserHost.whenReconciled()
      await mms.browserHost.captureFrame(thread.id, 'tab-read-1')
      await mms.browserHost.captureFrame(thread.id, 'tab-read-1', { observe: true })
      expect(seenObserve).toEqual([undefined, true])
      await expect(mms.browserHost.readPage(thread.id, 'tab-read-1')).resolves.toMatchObject({
        text: 'Bounded visible text', loading: false
      })
      await expect(mms.browserHost.readPage(otherThread.id, 'tab-read-1')).rejects.toMatchObject({ code: 'host_error' })
      await expect(mms.browserHost.readPage('missing-thread', 'tab-read-1')).rejects.toMatchObject({ code: 'unauthorized_thread' })
    } finally {
      await host.disconnect().catch(() => {})
    }
  })
})
