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
import { existsSync } from 'node:fs'
import { SessionManager } from '../src/browser-worker/session/SessionManager'
import { IndependentSession } from '../src/browser-worker/session/IndependentSession'
import { resolveCertifiedBrowser } from '../src/browser-worker/binary/resolver'
import { isProcessAlive } from '../src/browser-worker/lifecycle/process'
import { ephemeralUserDataDir } from '../src/browser-worker/lifecycle/paths'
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
setInterval(() => { document.getElementById('s').textContent = '${name}|value=' + f.value + '|keys=' + keys + '|width=' + innerWidth }, 50)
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

  const browserProcesses = (marker: string) => {
    try {
      return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(marker) && !line.includes(' ps '))
    } catch { return [] }
  }

  it('closing while the browser is still starting stops the browser it was launching', async () => {
    const roots = await createBrokerHome()
    const resolution = resolveCertifiedBrowser(MANAGED_BROWSER_ROOT)
    for (const delayMs of [0, 30, 150, 400]) {
      const profileId = `profile_race_${delayMs}_${Date.now()}`
      const session = new IndependentSession({ profileId, browserRoot: roots.browserRoot, artifactRoot: roots.artifactRoot, executablePath: resolution.executablePath!, browserVersion: '' }, { persistent: false })
      const starting = session.start(`${origin}/a`).then(() => 'started', () => 'refused')
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      await session.close()
      // Started or refused, nothing of it is left once close returned.
      await starting
      expect(browserProcesses(profileId)).toEqual([])
      expect(existsSync(ephemeralUserDataDir(roots.browserRoot, profileId, session.id))).toBe(false)
    }
  }, 120_000)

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
