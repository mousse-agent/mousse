import { mkdtemp } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { createInProcessBroker, ensureManagedChrome, startFixtureSite, workerRequest } from './fixtures/browser/harness'
import { chromeLaunchArgs, windowedChromeUserAgent } from '../src/browser-worker/cdp/launch'
import { ManagedSession } from '../src/browser-worker/session/Session'
import { processRecordPath, workspaceUserDataDir } from '../src/browser-worker/lifecycle/paths'

const chrome = await ensureManagedChrome()

describe('control changes that are refused', () => {
  const session = async (state: 'disconnected' | 'closed' | 'human-controlled') => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-browser-control-'))
    const value = new ManagedSession({ profileId: 'profile_control', browserRoot: join(root, 'browser'), artifactRoot: join(root, 'artifacts'), executablePath: 'chrome', browserVersion: '1' }, { persistent: false })
    // A started session whose Chromium went away (or that has closed) keeps its connection object.
    Object.assign(value as unknown as { chrome: unknown }, { chrome: {} })
    value.lifecycle = state
    return value
  }

  it('a disconnected session refuses take and release and stays disconnected', async () => {
    const value = await session('disconnected')
    expect(() => value.handle('control.take', { owner: 'human' })).toThrow(expect.objectContaining({ code: 'worker_disconnected' }))
    expect(() => value.handle('control.release', { controlLeaseId: value.controlLeaseId })).toThrow(expect.objectContaining({ code: 'worker_disconnected' }))
    expect(value.lifecycle).toBe('disconnected')
    expect(value.controlOwner).toBe('agent')
  })

  it('a closed session refuses take and stays closed', async () => {
    const value = await session('closed')
    expect(() => value.handle('control.take', { owner: 'human' })).toThrow(expect.objectContaining({ code: 'session_closed' }))
    expect(value.lifecycle).toBe('closed')
  })

  it('a release by a lease that is not the current one is refused at once', async () => {
    const value = await session('human-controlled')
    expect(() => value.handle('control.release', { controlLeaseId: 'lease_old' })).toThrow(expect.objectContaining({ code: 'stale_generation' }))
    expect(value.lifecycle).toBe('human-controlled')
  })
})

describe('managed browser setup_required', () => {
  it('keeps fixture DNS and profile overrides out of default Chromium arguments', () => {
    const base = { executablePath: 'chrome', userDataDir: 'C:\\isolated-browser-profile' }
    expect(chromeLaunchArgs(base).some((arg) => arg.startsWith('--host-resolver-rules'))).toBe(false)
    expect(chromeLaunchArgs({ ...base, extraArgs: ['--host-resolver-rules=MAP foo.test 127.0.0.1'] }))
      .toContain('--host-resolver-rules=MAP foo.test 127.0.0.1')
    expect(() => chromeLaunchArgs({ ...base, extraArgs: ['--user-data-dir=C:\\shared-profile'] })).toThrow(/profile or debugging isolation/)
  })

  it('names a browser without a window as the Chrome it is, not HeadlessChrome', () => {
    const base = { executablePath: 'chrome', userDataDir: '/isolated-browser-profile', browserVersion: '153.0.8010.36' }
    const agent = chromeLaunchArgs(base).find((arg) => arg.startsWith('--user-agent='))
    expect(agent).toBe(`--user-agent=${windowedChromeUserAgent('153.0.8010.36')}`)
    expect(agent).toContain(' Chrome/153.0.0.0 ')
    expect(agent).not.toContain('Headless')
    // A browser with a window, or one whose version is unknown, keeps its own.
    expect(chromeLaunchArgs({ ...base, headless: false }).some((arg) => arg.startsWith('--user-agent='))).toBe(false)
    expect(chromeLaunchArgs({ ...base, browserVersion: undefined }).some((arg) => arg.startsWith('--user-agent='))).toBe(false)
    expect(windowedChromeUserAgent('153.0.8010.36', 'darwin')).toBe('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36')
    expect(windowedChromeUserAgent('153.0.8010.36', 'win32')).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36')
    expect(windowedChromeUserAgent('153.0.8010.36', 'linux')).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36')
    expect(windowedChromeUserAgent('1')).toBeUndefined()
  })

  it('always starts without the automation mark, headless or with a window', () => {
    const base = { executablePath: 'chrome', userDataDir: '/isolated-browser-profile' }
    expect(chromeLaunchArgs(base)).toContain('--disable-blink-features=AutomationControlled')
    expect(chromeLaunchArgs({ ...base, headless: false })).toContain('--disable-blink-features=AutomationControlled')
    expect(chromeLaunchArgs(base)).not.toContain('--enable-automation')
  })

  it('fails closed with setup_required when no certified binary exists', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'mousse-browser-empty-'))
    const broker = new BrowserBroker({
      profileRoot: join(empty, 'profiles'),
      browserRoot: join(empty, 'browser'),
      artifactRoot: join(empty, 'artifacts'),
      policy: createAllowHttpPolicy(),
      transport: 'in-process'
    })
    const capabilities = await broker.start()
    expect(capabilities.setupRequired).toBe(true)
    expect(capabilities.ready).toBe(false)
    const response = await broker.call(workerRequest('profile_empty', 'session.open', { url: 'http://127.0.0.1:1/' }))
    expect(response.ok).toBe(false)
    expect(response.error?.code).toBe('setup_required')
    await broker.close()
  })

  it('shares concurrent startup and resets after a failed child initialization', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'mousse-browser-startup-'))
    const broker = new BrowserBroker({
      profileRoot: join(empty, 'profiles'),
      browserRoot: join(empty, 'browser'),
      artifactRoot: join(empty, 'artifacts'),
      policy: createAllowHttpPolicy(),
      transport: 'child-process',
      workerModulePath: join(empty, 'missing-worker.mjs')
    })
    const first = await Promise.allSettled([broker.start(), broker.start()])
    expect(first.every((result) => result.status === 'rejected'), JSON.stringify(first)).toBe(true)
    const retry = await broker.start().then(() => null, (error: Error & { code?: string }) => error)
    expect(retry).toBeInstanceOf(Error)
    expect((retry as Error & { code?: string }).code).toBe('setup_required')
    await broker.close()
  })
})

describe.skipIf(!chrome.ok)('managed Chromium lifecycle', () => {
  let origin = ''
  let closeSite: () => Promise<void> = async () => undefined

  beforeAll(async () => {
    const site = await startFixtureSite()
    origin = site.origin
    closeSite = site.close
  }, 120_000)

  afterAll(async () => {
    await closeSite()
  })

  it('starts and closes a managed session without a renderer-owned process', async () => {
    const { broker, capabilities } = await createInProcessBroker()
    expect(capabilities.transport).toBe('remote-debugging-pipe')
    expect(capabilities.ready).toBe(true)
    const opened = await broker.call(workerRequest('profile_life', 'session.open', { url: `${origin}/form.html` }))
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    const payload = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
    expect(payload.session.backend).toBe('managed-chromium')
    expect(payload.session.generation).toBe(1)
    expect(payload.observation.provenance).toBe('untrusted-page')
    expect(payload.observation.url).toContain('/form.html')
    const closed = await broker.call(workerRequest('profile_life', 'session.close', { sessionId: payload.session.id }))
    expect(closed.ok).toBe(true)
    const again = await broker.call(workerRequest('profile_life', 'observe', { sessionId: payload.session.id, tabId: payload.observation.tabId }))
    expect(again.ok).toBe(false)
    expect(again.error?.code).toBe('session_closed')
    await broker.close()
  }, 120_000)

  it('opens every tab in one window, so a tab behind is hidden and only the tab in front is painted', async () => {
    const { broker } = await createInProcessBroker()
    // Started and given its first tab at once: on Windows a tab made before Chromium's own window is up got a window of its own.
    const opened = await broker.call(workerRequest('profile_window', 'session.open', { url: `${origin}/moving.html?tab=first` }))
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    const { session, observation } = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
    const second = await broker.call(workerRequest('profile_window', 'tabs.new', { sessionId: session.id, url: `${origin}/moving.html?tab=second` }))
    expect(second.ok, JSON.stringify(second.error)).toBe(true)
    const text = async (tabId: string) => {
      const extracted = await broker.call(workerRequest('profile_window', 'extract', { sessionId: session.id, tabId }))
      expect(extracted.ok, JSON.stringify(extracted.error)).toBe(true)
      return (extracted.result as { text: string }).text
    }
    expect(await text((second.result as { id: string }).id)).toMatch(/StaticText visible/)
    expect(await text(observation.tabId)).toMatch(/StaticText hidden/)
    await broker.close()
  }, 120_000)

  it('removes ephemeral user data only after owned Chrome exits and retains persistent workspace data for reopen', async () => {
    const ephemeral = await createInProcessBroker()
    const opened = await ephemeral.broker.call(workerRequest('profile_cleanup', 'session.open', { url: `${origin}/form.html` }))
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    const session = (opened.result as { session: BrowserSessionRecord }).session
    const ephemeralDir = join(ephemeral.roots.browserRoot, 'user-data', 'profile_cleanup', 'ephemeral', session.id)
    expect(existsSync(ephemeralDir)).toBe(true)
    await ephemeral.broker.close()
    expect(existsSync(ephemeralDir)).toBe(false)

    const persistent = await createInProcessBroker()
    const first = await persistent.broker.call(workerRequest('profile_cleanup', 'session.open', { persistent: true, workspaceId: 'reopenable', url: `${origin}/form.html` }))
    expect(first.ok).toBe(true)
    const workspaceDir = join(persistent.roots.browserRoot, 'user-data', 'profile_cleanup', 'workspaces', 'reopenable')
    expect(existsSync(workspaceDir)).toBe(true)
    await persistent.broker.close()
    expect(existsSync(workspaceDir)).toBe(true)
    const reopened = await createInProcessBroker()
    const second = await reopened.broker.call(workerRequest('profile_cleanup', 'session.open', { persistent: true, workspaceId: 'reopenable' }))
    expect(second.ok).toBe(true)
    await reopened.broker.close()
  }, 120_000)

  it('isolates cookies across two profiles', async () => {
    const { broker } = await createInProcessBroker()
    const a = await broker.call(workerRequest('profile_alpha', 'session.open', { url: `${origin}/cookies.html?set=alpha` }))
    const b = await broker.call(workerRequest('profile_beta', 'session.open', { url: `${origin}/cookies.html` }))
    expect(a.ok && b.ok).toBe(true)
    const obsA = (a.result as { observation: BrowserObservation }).observation
    const obsB = (b.result as { observation: BrowserObservation }).observation
    const textA = `${obsA.title} ${obsA.elements.map((el) => `${el.name ?? ''} ${el.text ?? ''}`).join(' ')}`
    const textB = `${obsB.title} ${obsB.elements.map((el) => `${el.name ?? ''} ${el.text ?? ''}`).join(' ')}`
    expect(textA).toContain('mousse_fixture=alpha')
    expect(textB).not.toContain('mousse_fixture=alpha')
    expect(textB).toContain('empty')
    await broker.close()
  }, 120_000)

  it('enforces a persistent workspace single-writer lock', async () => {
    const first = await createInProcessBroker()
    const opened = await first.broker.call(workerRequest('profile_lock', 'session.open', { persistent: true, workspaceId: 'ws_shared', url: `${origin}/form.html` }))
    expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
    const second = await createInProcessBroker()
    const conflict = await second.broker.call(workerRequest('profile_lock', 'session.open', { persistent: true, workspaceId: 'ws_shared', url: `${origin}/form.html` }))
    expect(conflict.ok).toBe(false)
    // The second browser can't start while the first holds the profile: that class, with the cause.
    expect(conflict.error?.code).toBe('browser_cannot_start')
    expect(conflict.error?.details?.problem).toMatchObject({ kind: 'cannot-start', cause: expect.stringMatching(/profile/) })
    await second.broker.close()
    await first.broker.close()
  }, 120_000)

  it('a browser whose process ends answers a watcher at once, and its profile opens again without a restart', async () => {
    const { broker, roots } = await createInProcessBroker()
    const workspaceId = `ws_ended_${Date.now().toString(36)}`
    try {
      const opened = await broker.call(workerRequest('profile_ended', 'session.open', { persistent: true, workspaceId, url: `${origin}/form.html` }))
      expect(opened.ok, JSON.stringify(opened.error)).toBe(true)
      const { session, observation } = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
      const watch = { sessionId: session.id, tabId: observation.tabId, watchKey: 'watch_ended', waitMs: 20_000 }
      const first = await broker.call(workerRequest('profile_ended', 'frame.next', watch))
      expect(first.ok, JSON.stringify(first.error)).toBe(true)
      const seen = first.result as { frameSeq: number; stateSeq: number }
      // A watcher waits for the next picture; the browser's process is ended under it (a crash, the system, a kill).
      const waiting = broker.call(workerRequest('profile_ended', 'frame.next', { ...watch, afterFrame: seen.frameSeq, afterState: seen.stateSeq }))
      const record = JSON.parse(readFileSync(processRecordPath(workspaceUserDataDir(roots.browserRoot, 'profile_ended', workspaceId)), 'utf8')) as { pid: number }
      const endedAt = Date.now()
      process.kill(record.pid, 'SIGKILL')
      const answered = await waiting
      expect(Date.now() - endedAt).toBeLessThan(5_000)
      expect(answered.ok).toBe(false)
      expect(answered.error?.code).toBe('worker_disconnected')
      // Every later use hears the same, not a session that seems to be there.
      const observed = await broker.call(workerRequest('profile_ended', 'observe', { sessionId: session.id, tabId: observation.tabId }))
      expect(observed.error?.code).toBe('worker_disconnected')
      // The next use starts the browser again on the same profile, in the same service.
      const again = await broker.call(workerRequest('profile_ended', 'session.open', { persistent: true, workspaceId, url: `${origin}/form.html` }))
      expect(again.ok, JSON.stringify(again.error)).toBe(true)
      expect((again.result as { observation: BrowserObservation }).observation.url).toContain('/form.html')
      const closedOld = await broker.call(workerRequest('profile_ended', 'session.close', { sessionId: session.id }))
      expect(closedOld.ok, JSON.stringify(closedOld.error)).toBe(true)
    } finally {
      await broker.close()
    }
  }, 120_000)
})
