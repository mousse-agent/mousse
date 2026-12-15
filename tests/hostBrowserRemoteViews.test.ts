/**
 * The host browser pilot (#3182) seen from another computer, through the real remote adapters (`RemoteThreadBrowsers`
 * on the thread's computer, `RemoteThreadViews` on the viewer's, over a fake link) and real managed Chromium: the live
 * picture follows the tab that device selected, not another view's. A device's live stream has a connection of its own
 * (`<device>:v<n>`) for its lifetime; its view is still the device's view, as its actions are.
 *
 * Inputs listed: a remote New (held), a remote Show while holding, a hold renewal, a local window that stays on its own
 * tab, unwatch, and the device losing access.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { RemoteThreadBrowsers } from '../src/mms/bridge/remote/RemoteThreadBrowsers'
import { RemoteThreadViews } from '../src/mms/bridge/routed/remoteThreadViews'
import { EngineHost, type EngineHostPort } from '../src/mms/netEngine/session/host'
import { THREAD_VIEW_STREAM_METHOD, type ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { newId, type NodeId } from '../src/shared/net'
import type { EngineCaller } from '../src/mms/net/contracts'
import { fakeLink, helloFirst } from './netEngine/fakeLink'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-777777777778'
const THREAD = 'pilot-remote'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

describe.skipIf(!chrome.ok)('a pilot browser watched from another computer', () => {
  it('pictures follow the tab the device selected (New, Show), through renewal, unwatch and loss of access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-host-remote-'))
    const workerArtifactRoot = join(root, 'worker-artifacts')
    await mkdir(workerArtifactRoot)
    const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
    await broker.start()
    const site = await startFixtureSite()
    const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
      installationBrowserRoot: MANAGED_BROWSER_ROOT, threadExists: (threadId) => threadId === THREAD, createManagedBackend: () => broker,
      views: { computerName: 'Studio', personWaitMs: 300 }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: THREAD }) })
    const views = browser.views

    const viewerNode = newId('node') as NodeId
    const ownerNode = newId('node') as NodeId
    const link = fakeLink({ ownerOnCaller: ownerNode, callerOnOwner: viewerNode, grant: '1', endpoint: 'e' })
    helloFirst(link.outbound)
    const caller = { source: 'engine', node: viewerNode, role: 'owner', grant: '1', endpoint: 'e' } as unknown as EngineCaller
    const host = new RemoteThreadBrowsers({ browsers: () => views, admit: () => undefined, mayUse: () => undefined })
    new EngineHost(link.inbound, { caller: () => caller, name: () => 'Owner', threadview: (who, channel) => host.accept(who, channel) } as unknown as EngineHostPort)
    const shown: ThreadBrowserFrameEvent[] = []
    const window = { id: 'window-1', emit: (_type: string, data: unknown) => void shown.push(data as ThreadBrowserFrameEvent) }
    const viewer = new RemoteThreadViews({ open: () => link.outbound.open('mousse.rpc', THREAD_VIEW_STREAM_METHOD), status: () => undefined, online: () => link.outbound.isOpen(), computer: (node) => ({ node, name: 'Studio' }) })
    cleanups.push(async () => { viewer.close(); host.close(); await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
    const device = RemoteThreadBrowsers.connectionOf(viewerNode)
    const holders = () => Object.fromEntries(browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(THREAD)!, clientKey: 'check', access: 'read' }).tabs.map((tab) => [tab.id, tab.holder?.kind ?? 'none']))
    const pictured = () => { const frame = shown.filter((event) => event.frame?.pageKey).at(-1)?.frame; return frame ? JSON.parse(frame.pageKey!)[0] as string : undefined }

    // A window on this computer opens A and lets go.
    const local = await views.tab(THREAD, 'view-desk', { op: 'new', url: `${site.origin}/form.html` }, 'local-desk')
    const pageA = local.browser.tabId!
    await views.hold(THREAD, 'view-desk', { op: 'release', holdId: local.hold!.id }, 'local-desk')

    // The device opens B (as its routed tab row does, under the device's connection): B is its, held.
    const opened = await views.tab(THREAD, 'view-phone', { op: 'new', url: `${site.origin}/forms.html` }, device)
    const pageB = opened.browser.tabId!
    expect(pageB).not.toBe(pageA)
    expect(holders()[pageB]).toBe('person')
    expect((await host.view(caller, THREAD, 'view-phone')).browser.tabId).toBe(pageB)

    // Its live stream shows B, not the window's A.
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 800, fps: 10, viewId: 'view-phone' })
    await expect.poll(pictured, { timeout: 15_000 }).toBe(pageB)
    expect((await views.view(THREAD, { viewId: 'view-desk', connectionId: 'local-desk' })).tabId).toBe(pageA)

    // Its hold renews, and Show moves its picture (and its one hold) to A; the window is not moved.
    await host.hold(caller, THREAD, 'view-phone', { op: 'renew', holdId: opened.hold!.id })
    await views.tab(THREAD, 'view-phone', { op: 'show', tabId: pageA }, device)
    await expect.poll(pictured, { timeout: 15_000 }).toBe(pageA)
    expect(holders()).toMatchObject({ [pageA]: 'person', [pageB]: 'none' })
    expect((await views.view(THREAD, { viewId: 'view-desk', connectionId: 'local-desk' })).tabId).toBe(pageA)
    await views.tab(THREAD, 'view-phone', { op: 'show', tabId: pageB }, device)
    await expect.poll(pictured, { timeout: 15_000 }).toBe(pageB)

    // Unwatch ends that stream only; the device's view and hold stay.
    viewer.unwatch(window.id, ownerNode, THREAD, 'w1')
    await expect.poll(() => views.view(THREAD, { viewId: 'view-phone', connectionId: device }).then((view) => view.tabId), { timeout: 5_000 }).toBe(pageB)
    const count = shown.length
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(shown.length).toBe(count)
    expect(holders()[pageB]).toBe('person')

    // The device loses access: its hold ends.
    await views.endHoldsOf(device, [THREAD])
    expect(holders()[pageB]).toBe('none')
  }, 90_000)
})
