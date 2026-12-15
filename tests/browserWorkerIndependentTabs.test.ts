/**
 * A browser with independent tabs (`session.open` with `independentTabs: true`), on real Chromium (needs the managed
 * Chrome; skipped without it): a person holds tab A and types in it while the agent acts in tab B. Each page reports
 * what it received and its own size, so the assertions read the pages themselves.
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BrowserObservation, BrowserSessionRecord, BrowserViewerUpdate } from '../src/shared/browser/types'
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { SessionManager } from '../src/browser-worker/session/SessionManager'
import { IndependentSession } from '../src/browser-worker/session/IndependentSession'
import { resolveCertifiedBrowser } from '../src/browser-worker/binary/resolver'
import { isProcessAlive } from '../src/browser-worker/lifecycle/process'
import { ephemeralUserDataDir, profileBrowserRoot } from '../src/browser-worker/lifecycle/paths'
import { createBrokerHome, ensureManagedChrome, MANAGED_BROWSER_ROOT, workerRequest } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()

/** A page with one field; it prints what the field holds, how many keys it got, and its own layout width. */
const PAGE = (name: string) => `<!doctype html><title>${name}</title><body style="margin:20px;font:20px sans-serif">
<h1>${name}</h1><input id="f" aria-label="${name} field" style="font:20px sans-serif;width:400px;height:40px">
<button id="o" onclick="window.open('/b?popup', '_blank')">Open popup</button>
<p id="s">pending</p><script>
let keys = 0
const f = document.getElementById('f')
f.addEventListener('keydown', () => { keys += 1 })
// A draft in Alpha asks before the page goes (when the page had a person's input, as Chromium requires).
addEventListener('beforeunload', (event) => { if ('${name}' === 'Alpha' && f.value) { event.preventDefault(); event.returnValue = '' } })
let clip = 'unknown'
setInterval(() => {
  navigator.permissions.query({ name: 'clipboard-read' }).then((status) => { clip = status.state }, () => { clip = 'error' })
  document.getElementById('s').textContent = '${name}|value=' + f.value + '|keys=' + keys + '|width=' + innerWidth + '|clip=' + clip
}, 50)
</script></body>`

type Tab = { id: string; controlLeaseId: string; generation: number; lifecycle: string }

describe.skipIf(!chrome.ok)('a browser with independent tabs, on real Chromium', () => {
  let server: Server
  let origin = ''
  let manager: SessionManager
  const PROFILE = 'profile_independent'

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      // A page whose leave-page handler keeps it busy: a close neither finishes nor asks for a while.
      // A harmless local marker: /marker/set sets it, every /marker page says whether the browser sent it.
      if (req.url?.startsWith('/marker')) {
        const known = (req.headers.cookie ?? '').split('; ').includes('fixture_test=marker')
        if (req.url === '/marker/set') res.setHeader('Set-Cookie', 'fixture_test=marker; Max-Age=600; Path=/; SameSite=Strict')
        res.setHeader('Cache-Control', 'no-store')
        return res.end(`<!doctype html><title>${known ? 'present' : 'absent'}</title><p>local fixture</p>`)
      }
      if (req.url === '/hang') return res.end(`<!doctype html><title>Hang</title><p>Hang</p><script>addEventListener('beforeunload', () => { const t = Date.now(); while (Date.now() - t < 12000) {} })</script>`)
      res.end(PAGE(req.url?.includes('b') ? 'Bravo' : 'Alpha'))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
    const roots = await createBrokerHome()
    mkdirSync(roots.profileRoot, { recursive: true })
    mkdirSync(roots.artifactRoot, { recursive: true })
    manager = new SessionManager(roots)
  }, 120_000)

  afterAll(async () => {
    await manager?.closeAll().catch(() => undefined)
    await new Promise<void>((resolve) => server?.close(() => resolve()))
  })

  const call = <T>(method: Parameters<typeof workerRequest>[1], params: Record<string, unknown>) =>
    manager.handle(workerRequest(PROFILE, method, params)) as Promise<T>
  const status = (observation: BrowserObservation) => observation.elements.map((element) => `${element.name ?? ''} ${element.text ?? ''}`).join(' ')
  const read = async (session: string, tabId: string, expected: RegExp): Promise<string> => {
    let seen = ''
    for (let attempt = 0; attempt < 80; attempt += 1) {
      seen = (await call<{ text: string }>('extract', { sessionId: session, tabId })).text
      if (expected.test(seen)) return seen
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(seen).toMatch(expected)
    return seen
  }

  it('a person types in A while the agent types in B: no crossover, no resize, no fence, both painting', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation; independentTabs?: boolean }>('session.open', { url: `${origin}/a`, independentTabs: true })
    expect(opened).toMatchObject({ independentTabs: true, safeTabClose: true })
    const sessionId = opened.session.id
    const a = opened.observation.tabId
    const b = (await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })).id
    await read(sessionId, a, /Alpha\|value=\|keys=0\|width=\d+/)
    await read(sessionId, b, /Bravo\|value=\|keys=0\|width=\d+/)

    // The agent reads B before the person takes A: that observation must stay good.
    const observedB = await call<BrowserObservation>('observe', { sessionId, tabId: b })
    const fieldB = observedB.elements.find((element) => (element.name ?? '').includes('Bravo field'))!
    expect(fieldB, status(observedB)).toBeTruthy()
    const before = await call<{ tabs: Tab[] }>('tabs.list', { sessionId })
    const leaseB = before.tabs.find((tab) => tab.id === b)!
    const widthB = Number((await read(sessionId, b, /width=\d+/)).match(/width=(\d+)/)![1])

    // The person takes A, and lays it out at their own view's size.
    const heldA = await call<{ controlLeaseId: string; generation: number; lifecycle: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    expect(heldA.lifecycle).toBe('human-controlled')
    await call('page.resize', { sessionId, tabId: a, width: 700, height: 600, scale: 1 })
    await read(sessionId, a, /width=700\b/)
    const after = await call<{ tabs: Tab[] }>('tabs.list', { sessionId })
    expect(after.tabs.find((tab) => tab.id === b)).toMatchObject({ controlLeaseId: leaseB.controlLeaseId, generation: leaseB.generation, lifecycle: 'agent-controlled' })
    expect(after.tabs.find((tab) => tab.id === a)).toMatchObject({ controlLeaseId: heldA.controlLeaseId, lifecycle: 'human-controlled' })

    // At the same time: the person clicks A's field and types; the agent types into B with its earlier observation.
    const { spot } = await call<{ spot?: unknown }>('frame', { sessionId, tabId: a })
    const person = call<{ results: Array<{ applied: boolean }> }>('human.input', {
      sessionId, tabId: a, controlLeaseId: heldA.controlLeaseId,
      inputs: [{ input: { kind: 'click', x: 220, y: 100 }, spot }, { input: { kind: 'type', text: 'person' } }]
    })
    const agent = call<{ outcome: string }>('act', {
      requestId: 'req_b', sessionId, tabId: b, generation: observedB.generation, observationId: observedB.observationId,
      controlLeaseId: leaseB.controlLeaseId, timeoutMs: 10_000, action: { type: 'type', target: { kind: 'ref', ref: fieldB.ref }, text: 'agent' }
    })
    const [personDone, agentDone] = await Promise.all([person, agent])
    expect(personDone.results.every((result) => result.applied)).toBe(true)
    expect(agentDone.outcome).toBe('verified')
    await read(sessionId, a, /Alpha\|value=person\|keys=\d+\|width=700\b/)
    await read(sessionId, b, new RegExp(`Bravo\\|value=agent\\|keys=\\d+\\|width=${widthB}\\b`))

    // The agent is still refused on A, and A's lease never releases B.
    await expect(call('act', {
      requestId: 'req_a', sessionId, tabId: a, generation: heldA.generation, observationId: observedB.observationId,
      controlLeaseId: heldA.controlLeaseId, timeoutMs: 10_000, action: { type: 'type', target: { kind: 'ref', ref: fieldB.ref }, text: 'x' }
    })).rejects.toMatchObject({ code: 'human_controlled' })
    await expect(call('control.release', { sessionId, controlLeaseId: 'lease_stale' })).rejects.toMatchObject({ code: 'stale_generation' })

    // Both tabs paint at once, each at its own size.
    const watch = async (tabId: string): Promise<BrowserViewerUpdate> => {
      let seen = { frameSeq: 0, stateSeq: 0 } as BrowserViewerUpdate
      for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
        seen = await call<BrowserViewerUpdate>('frame.next', { sessionId, tabId, watchKey: `w_${tabId}`, maxWidth: 1600, maxFps: 5, afterFrame: seen.frameSeq, afterState: seen.stateSeq, waitMs: 2_000 })
        if (seen.picture) return seen
      }
      return seen
    }
    const [pictureA, pictureB] = await Promise.all([watch(a), watch(b)])
    expect(pictureA.picture?.viewport?.width).toBe(700)
    expect(pictureA.behind || pictureB.behind).toBe(false)
    expect(pictureB.picture?.viewport?.width).toBe(widthB)
    await call('frame.stop', { sessionId, watchKey: `w_${a}` })

    // The person gives A back by its lease; closing B leaves A alone.
    await call('control.release', { sessionId, controlLeaseId: heldA.controlLeaseId })
    expect(await call('tabs.close', { sessionId, tabId: b })).toEqual({ closed: true })
    expect((await call<{ tabs: Tab[] }>('tabs.list', { sessionId })).tabs.map((tab) => tab.id)).toEqual([a])
    await read(sessionId, a, /Alpha\|value=person/)
    await call('session.close', { sessionId })
  }, 120_000)

  const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> => {
    let value = await read()
    for (let attempt = 0; attempt < 100 && !ok(value); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      value = await read()
    }
    expect(ok(value), JSON.stringify(value)).toBe(true)
    return value
  }
  const ids = async (sessionId: string) => (await call<{ tabs: Tab[] }>('tabs.list', { sessionId })).tabs.map((tab) => tab.id)

  it('closing a tab runs its leave-page check: Stay keeps the draft, Leave closes it, the last tab too; other tabs carry on', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a`, independentTabs: true })
    const sessionId = opened.session.id
    const a = opened.observation.tabId
    const bTab = await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })
    const b = bTab.id

    // A site's window.open in B opens in B's lane: it carries B's lease, and A is untouched.
    const observedB = await call<BrowserObservation>('observe', { sessionId, tabId: b })
    const button = observedB.elements.find((element) => (element.name ?? '').includes('Open popup'))!
    await call('act', {
      requestId: 'req_popup', sessionId, tabId: b, generation: observedB.generation, observationId: observedB.observationId,
      controlLeaseId: bTab.controlLeaseId, timeoutMs: 10_000, action: { type: 'click', target: { kind: 'ref', ref: button.ref } }
    })
    const listed = await until(() => call<{ tabs: Tab[] }>('tabs.list', { sessionId }), (value) => value.tabs.length === 3)
    const popup = listed.tabs.find((tab) => tab.id !== a && tab.id !== b)!
    expect(popup.controlLeaseId).toBe(bTab.controlLeaseId)
    // Listed at the address it loaded, even when it committed before its tab was set up.
    await until(async () => (await call<{ tabs: Array<{ id: string; url: string }> }>('tabs.list', { sessionId })).tabs.find((tab) => tab.id === popup.id)?.url, (url) => url === `${origin}/b?popup`)
    expect(await call('tabs.close', { sessionId, tabId: popup.id })).toEqual({ closed: true })
    expect(await ids(sessionId)).toEqual([a, b])

    // A person writes a draft in A.
    const held = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    const { spot } = await call<{ spot?: unknown }>('frame', { sessionId, tabId: a })
    await call('human.input', { sessionId, tabId: a, controlLeaseId: held.controlLeaseId, inputs: [{ input: { kind: 'click', x: 220, y: 100 }, spot }, { input: { kind: 'type', text: 'draft' } }] })
    await read(sessionId, a, /Alpha\|value=draft/)

    // Close asks; asking again while the page asks answers the same. B carries on meanwhile.
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    await read(sessionId, b, /Bravo\|value=\|/)
    const dialog = (answer: boolean) => call('human.input', { sessionId, tabId: a, controlLeaseId: held.controlLeaseId, input: { kind: 'dialog', accept: answer } })

    // Stay: the tab and its draft remain, and it still takes input.
    await dialog(false)
    await read(sessionId, a, /Alpha\|value=draft/)
    expect(await ids(sessionId)).toEqual([a, b])

    // An ordinary close (no draft) closes at once; closing it again answers the same.
    expect(await call('tabs.close', { sessionId, tabId: b })).toEqual({ closed: true })
    expect(await call('tabs.close', { sessionId, tabId: b })).toEqual({ closed: true })
    expect(await ids(sessionId)).toEqual([a])

    // The last tab asks too; Leave closes it, and only then does it read as closed.
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    expect(await ids(sessionId)).toEqual([a])
    await dialog(true)
    await until(() => ids(sessionId), (value) => value.length === 0)
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: true })

    // The browser stays with no tab, and opens one again.
    const again = await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })
    expect(await ids(sessionId)).toEqual([again.id])
    await call('session.close', { sessionId })
  }, 120_000)

  /** Processes whose command line names `marker`. A failed listing fails the test: it never reads as none left. */
  const browserProcesses = (marker: string) => {
    const listing = process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      : execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(listing.trim().length).toBeGreaterThan(0)
    return listing.split(/\r?\n/).filter((line) => line.includes(marker) && !line.includes(' ps ') && !line.includes('Get-CimInstance'))
  }

  it('closing while the browser is still starting stops the browser it was launching', async () => {
    const roots = await createBrokerHome()
    const resolution = resolveCertifiedBrowser(MANAGED_BROWSER_ROOT)
    // Three launches at once, each closed at points across startup: early ones catch helpers forked before the root
    // is signalled (zygotes), which must be gone with it.
    await Promise.all([0, 1, 2].map((lane) => closeWhileStarting(roots, resolution.executablePath!, lane)))
  }, 120_000)

  const closeWhileStarting = async (roots: { browserRoot: string; artifactRoot: string }, executablePath: string, lane: number) => {
    for (const delayMs of [0, 30, 45, 75, 105, 150, 210, 290, 400]) {
      const profileId = `profile_race_${lane}_${delayMs}_${Date.now()}`
      const resolution = { executablePath }
      const session = new IndependentSession({ profileId, browserRoot: roots.browserRoot, artifactRoot: roots.artifactRoot, executablePath: resolution.executablePath!, browserVersion: '' }, { persistent: false })
      const starting = session.start(`${origin}/a`).then(() => 'started', () => 'refused')
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      await session.close()
      // Started or refused, nothing of it is left once close returned.
      await starting
      expect(browserProcesses(profileId)).toEqual([])
      expect(existsSync(ephemeralUserDataDir(roots.browserRoot, profileId, session.id))).toBe(false)
    }
  }

  it('a browser that dies by itself is let go of: process, profile and session', async () => {
    const roots = await createBrokerHome()
    const resolution = resolveCertifiedBrowser(MANAGED_BROWSER_ROOT)
    const profileId = `profile_dies_${Date.now()}`
    const session = new IndependentSession({ profileId, browserRoot: roots.browserRoot, artifactRoot: roots.artifactRoot, executablePath: resolution.executablePath!, browserVersion: '' }, { persistent: false })
    await session.start(`${origin}/a`)
    const pid = session.browserPid!
    process.kill(pid, 'SIGKILL')
    await until(async () => existsSync(ephemeralUserDataDir(roots.browserRoot, profileId, session.id)) || isProcessAlive(pid), (alive) => !alive)
    expect(session.browserGone).toBe(true)
    expect(browserProcesses(profileId)).toEqual([])
    await expect(Promise.resolve().then(() => session.handle('tabs.list', {}))).rejects.toMatchObject({ code: 'session_closed' })
  }, 120_000)

  const person = async (sessionId: string, tabId: string, lease: string, text: string) => {
    const { spot } = await call<{ spot?: unknown }>('frame', { sessionId, tabId })
    await call('human.input', { sessionId, tabId, controlLeaseId: lease, inputs: [{ input: { kind: 'click', x: 220, y: 100 }, spot }, { input: { kind: 'key', key: 'End' } }, { input: { kind: 'type', text } }] })
  }
  const agentAct = (sessionId: string, tabId: string, lease: string) => call('act', {
    requestId: 'req_' + Math.random().toString(36).slice(2), sessionId, tabId, generation: 1, observationId: 'obs_none',
    controlLeaseId: lease, timeoutMs: 5_000, action: { type: 'key', key: 'Tab' }
  })

  it('a leave-page prompt survives giving the browser back: no mark closes it, the agent waits, the person stays, types and leaves', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a`, independentTabs: true })
    const sessionId = opened.session.id
    const a = opened.observation.tabId
    let held = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    await person(sessionId, a, held.controlLeaseId, 'draft')
    await read(sessionId, a, /Alpha\|value=draft\|/)
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })

    // Given back while the prompt is open (a release, as on a disconnect): longer than every mark wait, nothing closes.
    const released = await call<{ lifecycle: string }>('control.release', { sessionId, controlLeaseId: held.controlLeaseId })
    expect(released.lifecycle).toBe('agent-controlled')
    await new Promise((resolve) => setTimeout(resolve, 7_000))
    expect(await ids(sessionId)).toEqual([a])
    const agentLease = (await call<{ tabs: Tab[] }>('tabs.list', { sessionId })).tabs[0]!.controlLeaseId
    await expect(agentAct(sessionId, a, agentLease)).rejects.toMatchObject({ code: 'human_controlled' })

    // Taken again without waiting on the page's mark; Stay keeps the tab and its draft, and it takes more typing.
    const taking = Date.now()
    held = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    expect(Date.now() - taking).toBeLessThan(1_500)
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    await call('human.input', { sessionId, tabId: a, controlLeaseId: held.controlLeaseId, input: { kind: 'dialog', accept: false } })
    await person(sessionId, a, held.controlLeaseId, ' more')
    await read(sessionId, a, /Alpha\|value=draft more\|/)

    // Leave: only now is it closed.
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    await call('human.input', { sessionId, tabId: a, controlLeaseId: held.controlLeaseId, input: { kind: 'dialog', accept: true } })
    await until(() => ids(sessionId), (value) => value.length === 0)
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: true })
    await call('session.close', { sessionId })
  }, 120_000)

  it('a close that neither finishes nor asks reads as stalled or cancelled, and the tab stays', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/hang`, independentTabs: true })
    const sessionId = opened.session.id
    const tabId = opened.observation.tabId
    const abort = new AbortController()
    const cancelled = manager.handle(workerRequest(PROFILE, 'tabs.close', { sessionId, tabId }), abort.signal)
    setTimeout(() => abort.abort('cancelled'), 200)
    expect(await cancelled).toEqual({ closed: false, reason: 'cancelled' })
    expect(await call('tabs.close', { sessionId, tabId })).toEqual({ closed: false, reason: 'stalled' })
    expect(await ids(sessionId)).toEqual([tabId])
    await call('session.close', { sessionId })
  }, 120_000)

  it('a tab detached but alive stays listed and unavailable, comes back with its draft, refuses stale input, and closes only when destroyed', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a`, independentTabs: true })
    const sessionId = opened.session.id
    const a = opened.observation.tabId
    const b = (await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })).id
    const heldA = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    await person(sessionId, a, heldA.controlLeaseId, 'draft')
    await read(sessionId, a, /Alpha\|value=draft\|/)
    const { spot: oldSpot } = await call<{ spot?: unknown }>('frame', { sessionId, tabId: a })

    // Reaching inside on purpose: Chromium detaching a live tab is what is under test. Reattaching waits a while here.
    const owner = (manager as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as { chrome: { cdp: { send: <T>(method: string, params?: Record<string, unknown>) => Promise<T> } }; lanes: Set<{ session: { tabs: Map<string, { cdpSessionId: string; targetId: string }> } }> }
    const laneA = [...owner.lanes].find((lane) => lane.session.tabs.has(a))!
    const { cdpSessionId, targetId } = laneA.session.tabs.get(a)!
    process.env.MOUSSE_BROWSER_TEST_DELAY_REATTACH_MS = '3000'
    try {
      await owner.chrome.cdp.send('Target.detachFromTarget', { sessionId: cdpSessionId })
      const during = await until(() => call<{ tabs: Array<Tab & { available: boolean }> }>('tabs.list', { sessionId }), (value) => value.tabs.some((tab) => tab.id === a && !tab.available))
      expect(during.tabs.map((tab) => [tab.id, tab.available])).toEqual([[a, false], [b, true]])
      await expect(call('observe', { sessionId, tabId: a })).rejects.toMatchObject({ code: 'timeout', message: expect.stringContaining('tab_unavailable') })
      await expect(call('human.input', { sessionId, tabId: a, controlLeaseId: heldA.controlLeaseId, input: { kind: 'type', text: 'lost' } })).rejects.toMatchObject({ code: 'timeout' })
      expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'stalled' })
      // The other tab carries on: a person takes it and types there.
      const heldB = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: b })
      await person(sessionId, b, heldB.controlLeaseId, 'other')
      await read(sessionId, b, /Bravo\|value=other\|/)
      const { targetInfos } = await owner.chrome.cdp.send<{ targetInfos: Array<{ targetId: string }> }>('Target.getTargets')
      expect(targetInfos.some((info) => info.targetId === targetId)).toBe(true)
    } finally {
      delete process.env.MOUSSE_BROWSER_TEST_DELAY_REATTACH_MS
    }

    // Back, with its draft. Input made on a picture from before is refused; on a new one it lands.
    await until(() => call<{ tabs: Array<Tab & { available: boolean }> }>('tabs.list', { sessionId }), (value) => value.tabs.find((tab) => tab.id === a)?.available === true)
    await read(sessionId, a, /Alpha\|value=draft\|/)
    const stale = await call<{ results: Array<{ applied: boolean }> }>('human.input', { sessionId, tabId: a, controlLeaseId: heldA.controlLeaseId, inputs: [{ input: { kind: 'click', x: 220, y: 100 }, spot: oldSpot }] }).then((value) => value.results[0]!.applied, () => false)
    expect(stale).toBe(false)
    await person(sessionId, a, heldA.controlLeaseId, ' more')
    await read(sessionId, a, /Alpha\|value=draft more\|/)

    // Closed only when Chromium destroys it: the person leaves.
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: false, reason: 'beforeunload' })
    await call('human.input', { sessionId, tabId: a, controlLeaseId: heldA.controlLeaseId, input: { kind: 'dialog', accept: true } })
    await until(() => ids(sessionId), (value) => value.length === 1)
    expect(await ids(sessionId)).toEqual([b])
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: true })
    await call('session.close', { sessionId })
  }, 120_000)

  it('a person\'s tab list reads the browser\'s titles once however many tabs are open, and falls back when that read fails', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a`, independentTabs: true })
    const sessionId = opened.session.id
    const tabs = [opened.observation.tabId]
    for (let count = 0; count < 3; count += 1) tabs.push((await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })).id)
    // Counting on the real connection to Chromium, under the lanes.
    const owner = (manager as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as { chrome: { cdp: { send: (...args: unknown[]) => Promise<unknown> } } }
    const realSend = owner.chrome.cdp.send
    let reads = 0
    let failReads = false
    owner.chrome.cdp.send = function (this: unknown, ...args: unknown[]) {
      if (args[0] === 'Target.getTargets') {
        reads += 1
        if (failReads) return Promise.reject(new Error('refused'))
      }
      return realSend.apply(this, args)
    }
    try {
      await until(() => call<{ tabs: Array<{ id: string; title: string }> }>('tabs.list', { sessionId, viewer: true }), (value) => value.tabs.every((tab) => tab.title === (tab.id === tabs[0] ? 'Alpha' : 'Bravo')))
      reads = 0
      const listed = await call<{ tabs: Array<{ id: string; title: string }> }>('tabs.list', { sessionId, viewer: true })
      expect(reads).toBe(1)
      expect(listed.tabs.map((tab) => [tab.id, tab.title])).toEqual(tabs.map((id, index) => [id, index === 0 ? 'Alpha' : 'Bravo']))
      // The agents' list reads nothing from Chromium.
      reads = 0
      await call('tabs.list', { sessionId })
      expect(reads).toBe(0)
      // A failed read: one attempt, and each tab keeps the title its page last reported.
      failReads = true
      reads = 0
      const fallback = await call<{ tabs: Array<{ id: string; title: string }> }>('tabs.list', { sessionId, viewer: true })
      expect(reads).toBe(1)
      expect(fallback.tabs.map((tab) => tab.id)).toEqual(tabs)
      expect(fallback.tabs.every((tab) => tab.title.length > 0)).toBe(true)
    } finally {
      owner.chrome.cdp.send = realSend
    }
    await call('session.close', { sessionId })
  }, 120_000)

  it('the clipboard stays refused while any tab is held, through overlapping holds and a held tab closing', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a`, independentTabs: true })
    const sessionId = opened.session.id
    const a = opened.observation.tabId
    const b = (await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })).id
    await read(sessionId, b, /clip=(prompt|granted)/)
    const heldA = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: a })
    const heldB = await call<{ controlLeaseId: string }>('control.take', { sessionId, owner: 'human', tabId: b })
    await call('control.release', { sessionId, controlLeaseId: heldA.controlLeaseId })
    await read(sessionId, b, /clip=denied/)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await read(sessionId, b, /clip=denied/)
    await call('control.release', { sessionId, controlLeaseId: heldB.controlLeaseId })
    await read(sessionId, b, /clip=(prompt|granted)/)
    // A held tab that closes gives the clipboard back with it.
    await call('control.take', { sessionId, owner: 'human', tabId: a })
    await read(sessionId, b, /clip=denied/)
    expect(await call('tabs.close', { sessionId, tabId: a })).toEqual({ closed: true })
    await read(sessionId, b, /clip=(prompt|granted)/)
    await call('session.close', { sessionId })
  }, 120_000)

  type Owner = { chrome: { process: { spawnargs: string[] }; cdp: { send: <T>(method: string, params?: Record<string, unknown>) => Promise<T> } } }
  const ownerOf = (sessionId: string) => (manager as unknown as { sessions: Map<string, unknown> }).sessions.get(sessionId) as Owner
  const pages = async (owner: Owner) => (await owner.chrome.cdp.send<{ targetInfos: Array<{ type: string }> }>('Target.getTargets')).targetInfos.filter((info) => info.type === 'page').length

  it('starts without a window of its own: one page per tab, the first and last close, and New again in the same session', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/b`, independentTabs: true })
    const sessionId = opened.session.id
    const owner = ownerOf(sessionId)
    expect(owner.chrome.process.spawnargs.filter((arg) => arg === '--no-startup-window')).toHaveLength(1)
    // Nothing besides the tab: no blank page of Chromium's own, now or after the unclaimed-page wait would have passed.
    expect(await pages(owner)).toBe(1)
    const second = (await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })).id
    expect(await pages(owner)).toBe(2)
    expect(await call('tabs.close', { sessionId, tabId: opened.observation.tabId })).toEqual({ closed: true })
    expect(await call('tabs.close', { sessionId, tabId: second })).toEqual({ closed: true })
    expect(await ids(sessionId)).toEqual([])
    await until(() => pages(owner), (count) => count === 0)
    // The browser stays up with no page, and opens one again later.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    const again = await call<Tab>('tabs.new', { sessionId, url: `${origin}/b` })
    expect(await ids(sessionId)).toEqual([again.id])
    expect(await pages(owner)).toBe(1)
    await read(sessionId, again.id, /Bravo\|value=\|/)
    await call('session.close', { sessionId })

    // A browser without independent tabs keeps Chromium's own start.
    const plain = await call<{ session: BrowserSessionRecord }>('session.open', { url: `${origin}/b` })
    const managed = (manager as unknown as { sessions: Map<string, { chrome: Owner['chrome'] }> }).sessions.get(plain.session.id)!
    expect(managed.chrome.process.spawnargs).not.toContain('--no-startup-window')
    await call('session.close', { sessionId: plain.session.id })
  }, 120_000)

  it('keeps an owner\'s site data across its pages and an orderly restart, apart from another workspace, with one writer', async () => {
    const profileId = `profile_persist_${Date.now()}`
    const roots = await createBrokerHome()
    mkdirSync(roots.profileRoot, { recursive: true })
    mkdirSync(roots.artifactRoot, { recursive: true })
    const first = new SessionManager(roots)
    const second = new SessionManager(roots)
    const open = (target: SessionManager, workspaceId: string, path: string) =>
      target.handle(workerRequest(profileId, 'session.open', { workspaceId, persistent: true, independentTabs: true, url: origin + path })) as Promise<{ session: BrowserSessionRecord; observation: BrowserObservation }>
    try {
      const initial = await open(first, 'alpha', '/marker/set')
      expect(initial.observation.title).toBe('absent')
      const sessionId = initial.session.id
      const tab = await first.handle(workerRequest(profileId, 'tabs.new', { sessionId, url: `${origin}/marker/check` })) as Tab
      expect((await first.handle(workerRequest(profileId, 'observe', { sessionId, tabId: tab.id })) as BrowserObservation).title).toBe('present')
      // The same workspace from elsewhere is refused while it is open; another workspace has none of its data.
      await expect(open(second, 'alpha', '/marker/check')).rejects.toMatchObject({ code: 'browser_cannot_start' })
      expect((await open(second, 'beta', '/marker/check')).observation.title).toBe('absent')
      await first.closeAll()
      const restarted = new SessionManager(roots)
      try {
        expect((await open(restarted, 'alpha', '/marker/check')).observation.title).toBe('present')
      } finally {
        await restarted.closeAll()
      }
    } finally {
      await first.closeAll().catch(() => undefined)
      await second.closeAll().catch(() => undefined)
      rmSync(profileBrowserRoot(roots.browserRoot, profileId), { recursive: true, force: true })
    }
  }, 120_000)

  it('follows same-document address changes of the main frame for viewers, lists and observations, not those of a frame inside', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/a?alpha`, independentTabs: true })
    const sessionId = opened.session.id
    const tabId = opened.observation.tabId
    // Reaching inside on purpose: the page's own history calls are what is under test.
    const owner = ownerOf(sessionId) as Owner & { lanes: Set<{ session: { tabs: Map<string, { cdpSessionId: string }> } }> }
    const pageSession = [...owner.lanes][0]!.session.tabs.get(tabId)!.cdpSessionId
    const evaluate = (expression: string) => (owner.chrome.cdp.send as unknown as (method: string, params: Record<string, unknown>, options: { sessionId: string }) => Promise<unknown>)('Runtime.evaluate', { expression, awaitPromise: true }, { sessionId: pageSession })
    let seen = { frameSeq: 0, stateSeq: 0 } as BrowserViewerUpdate
    let firstPage: string | undefined
    // A state-only update carries no picture, so the newest picture is kept from the update that brought it.
    let picture: NonNullable<BrowserViewerUpdate['picture']>['navigation'] | undefined
    /**
     * Watches until the tab's address and its newest picture's address are both exactly `origin + suffix` (the page
     * itself stays still: no repaint of its own), each picture of the one document it opened on. Fails at the deadline.
     */
    const shows = async (suffix: string) => {
      const expected = origin + suffix
      for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
        seen = await call<BrowserViewerUpdate>('frame.next', { sessionId, tabId, watchKey: 'moves', maxWidth: 800, maxFps: 5, afterFrame: seen.frameSeq, afterState: seen.stateSeq, waitMs: 1_000 })
        const fresh = seen.picture?.navigation
        if (fresh) {
          picture = fresh
          firstPage ??= picture.page
          // The same document all along: a real token, on the tab and on every picture.
          expect(firstPage).toMatch(/^doc_/)
          expect(picture.page).toBe(firstPage)
          expect(seen.page).toBe(firstPage)
        }
        if (seen.url === expected && picture?.url === expected) return
      }
      throw new Error(`by the deadline the tab showed ${seen.url} and its picture ${picture?.url ?? 'nothing'}, not both ${expected}`)
    }
    const listed = async () => (await call<{ tabs: Array<{ url: string }> }>('tabs.list', { sessionId })).tabs[0]!.url
    await shows('/a?alpha')
    for (const [expression, suffix] of [
      [`history.replaceState(null, '', '?beta')`, '/a?beta'],
      [`history.pushState(null, '', '?gamma')`, '/a?gamma'],
      [`location.hash = 'here'`, '/a?gamma#here'],
      [`new Promise((done) => { addEventListener('popstate', () => done(1), { once: true }); history.back() })`, '/a?gamma'],
      [`new Promise((done) => { addEventListener('popstate', () => done(1), { once: true }); history.forward() })`, '/a?gamma#here']
    ] as const) {
      await evaluate(expression)
      await shows(suffix)
      expect(await listed()).toBe(origin + suffix)
      expect((await call<BrowserObservation>('observe', { sessionId, tabId })).url).toBe(origin + suffix)
    }
    // A frame inside moving within its own document leaves the tab's address alone.
    await evaluate(`new Promise((done) => { const frame = document.createElement('iframe'); frame.src = '/b'; frame.onload = () => { frame.contentWindow.history.replaceState(null, '', '/b?child'); done(1) }; document.body.append(frame) })`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await listed()).toBe(`${origin}/a?gamma#here`)
    await call('frame.stop', { sessionId, watchKey: 'moves' })
    await call('session.close', { sessionId })
  }, 120_000)

  it('without independentTabs a person taking the browser still fences the agent everywhere', async () => {
    const opened = await call<{ session: BrowserSessionRecord; observation: BrowserObservation; independentTabs?: boolean }>('session.open', { url: `${origin}/a` })
    expect(opened.independentTabs).toBeUndefined()
    const sessionId = opened.session.id
    const b = (await call<{ id: string }>('tabs.new', { sessionId, url: `${origin}/b` })).id
    const observedB = await call<BrowserObservation>('observe', { sessionId, tabId: b })
    const fieldB = observedB.elements.find((element) => (element.name ?? '').includes('Bravo field'))!
    await call('control.take', { sessionId, owner: 'human', tabId: opened.observation.tabId })
    await expect(call('act', {
      requestId: 'req_old', sessionId, tabId: b, generation: observedB.generation, observationId: observedB.observationId,
      controlLeaseId: opened.session.controlLeaseId, timeoutMs: 10_000, action: { type: 'type', target: { kind: 'ref', ref: fieldB.ref }, text: 'x' }
    })).rejects.toMatchObject({ code: 'human_controlled' })
    await call('session.close', { sessionId })
  }, 120_000)
})
