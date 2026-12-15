/**
 * Pilot admission with a Mousse window alive, and a bot's list entry from the host's tabs, on real managed Chromium
 * against a local fixture site (skipped without it). A turn of a pilot thread at the window, and a bot run on a pilot
 * home while a window is on screen, go straight to the host's tabs: no in-app tab is asked for or waited on (the wait is
 * set to nothing, so any wait fails). A thread outside the pilot still waits for its window's tab, as before.
 *
 * Inputs listed: a GUI turn through the runtime's access, target and capabilities and `dispatchBrowserTool`; a bot's chat
 * and work lanes at once with a window alive; a page the person opened and the bot's pages seen both ways; a handover
 * thread outside; the bots list entry and its change notices before and after the runs end; the run's grant at its end.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { HOST_BROWSER_SESSION_ID } from '../src/mms/browser/host/hostAdapters'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { dispatchBrowserTool } from '../src/mms/orchestrator/browser/dispatch'
import { snapshotBrowserExecutionBinding } from '../src/mms/orchestrator/browser/binding'
import { BotTabs } from '../src/mms/bots/browser/BotTabs'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool } from '../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../src/shared/browser/runtime'
import type { ExecutionContext } from '../src/shared/execution/types'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-77777777777d'
const HOME = 'bot-home'
const GUI_THREAD = 'pilot-gui'
const PLAIN = 'plain-thread'
const HANDOVER = 'handover-thread'
const botId = 'bot_1'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-bot-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, isBotHomeThread: (id) => id === HOME, tabWait: { timeoutMs: 0 },
    threadExists: (id) => [HOME, GUI_THREAD, PLAIN, HANDOVER].includes(id), createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: `${HOME},${GUI_THREAD},${HANDOVER}` }) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  // A Mousse window of the profile is on screen.
  browser.windowPresence('gui-window', true)
  return { browser, site }
}

/** The runtime port as `MousseMainService` builds it, over the service's own access, target and capabilities. */
function runtimeOf(browser: MmsBrowserService): BrowserRuntimePort {
  return {
    requestAccess: (context, signal) => browser.requestAccess(context, signal),
    resolveTarget: (context) => browser.runtimeTarget(context),
    capabilities: (context) => browser.runtimeCapabilities(context),
    dispatch: async (context, name, args) => {
      const result = await browser.dispatch(context, name, args)
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
      return result.value
    }
  }
}

describe.skipIf(!chrome.ok)('the host browser pilot with a window alive', () => {
  it('a GUI turn of a pilot thread opens a host page without an in-app tab; a thread outside the pilot still waits for one', async () => {
    const { browser, site } = await harness()
    const execution = (threadId: string): ExecutionContext => ({ profileId, threadId, turnId: `${threadId}-turn`, actor: { kind: 'main' }, source: 'gui', policySnapshotId: policy.id, cancellationId: 'c',
      browserGrant: { grantId: 'g1', rootThreadId: threadId, lease: true } })
    const port = runtimeOf(browser)
    await expect(port.requestAccess!(execution(GUI_THREAD))).resolves.toBe('already-allowed')
    expect(port.resolveTarget(execution(GUI_THREAD))).toEqual({ backend: 'managed-chromium' })
    expect(port.capabilities!(execution(GUI_THREAD))).toMatchObject({ screenshots: false })
    const binding = snapshotBrowserExecutionBinding({ mode: 'structured', vision: false, policy, execution: execution(GUI_THREAD) })
    const answer = await dispatchBrowserTool({ port, binding, name: 'browser_open', args: { url: `${site.origin}/form.html` } })
    expect(answer.isError).toBeFalsy()
    expect(JSON.parse(answer.text).session.id).toBe(HOST_BROWSER_SESSION_ID)
    // Outside the pilot: the window's tab is waited for (here, at once refused), as before.
    await expect(port.requestAccess!(execution(PLAIN))).rejects.toMatchObject({ code: 'setup_required' })
    expect(() => port.resolveTarget(execution(PLAIN))).toThrow(/in-app browser tab/)
    const plain = await dispatchBrowserTool({ port, binding: snapshotBrowserExecutionBinding({ mode: 'structured', vision: false, policy, execution: execution(PLAIN) }), name: 'browser_open', args: {} })
    expect(plain.isError).toBe(true)
  }, 60_000)

  it('a bot\'s two lanes open their own host pages with a window alive; its list entry follows the host\'s tabs past its runs', async () => {
    const { browser, site } = await harness()
    const notices: string[] = []
    const bot = new BotTabs({ profileId, browser: () => browser, homeThread: (id) => (id === botId ? HOME : undefined), botOfHomeThread: (id) => (id === HOME ? botId : undefined), listedSettleMs: 1 })
    bot.setChanged((id) => void notices.push(id))
    cleanups.push(() => bot.dispose())
    const turn = (lane: 'chat' | 'run') => {
      const runId = `r-${lane}`
      const started = bot.turn({ botId, activationId: `a-${lane}`, runId, homeThreadId: HOME, lane, signal: new AbortController().signal })!
      const context = { execution: started.binding.execution, policy: started.binding.policy }
      return (tool: BrowserAutomationTool, args: Record<string, unknown>) => started.runtime.dispatch(context, tool, args)
    }
    const chat = turn('chat')
    const work = turn('run')
    const opened = await Promise.all([chat('browser_open', { url: `${site.origin}/form.html?chat` }), work('browser_open', { url: `${site.origin}/form.html?work` })])
    const pages = opened.map((output) => output.observation!.tabId)
    expect(new Set(pages).size).toBe(2)
    for (const output of opened) {
      expect(output.session?.id).toBe(HOST_BROWSER_SESSION_ID)
      expect(output.observation?.warnings ?? []).not.toContain(expect.stringMatching(/without a window/))
    }
    // The list entry: a page's title and host from the host's tabs, never its address; no background note.
    await expect.poll(() => bot.listed(botId)?.site, { timeout: 5_000 }).toBe(new URL(site.origin).host)
    expect(JSON.stringify(bot.listed(botId))).not.toContain('/form.html')
    expect(notices).toContain(botId)
    const view = await bot.view(botId, { viewId: 'view-desk', connectionId: 'gui-window' })
    expect(view.background).toBeUndefined()
    expect(view.tabs?.map((tab) => tab.id).sort()).toEqual([...pages].sort())
    // A page the person opens is the bot's to see too, and the bot's pages are the person's.
    const person = await browser.views.tab(HOME, 'view-desk', { op: 'new', url: `${site.origin}/forms.html` }, 'gui-window')
    await browser.views.hold(HOME, 'view-desk', { op: 'release', holdId: person.hold!.id }, 'gui-window')
    const seenByBot = await work('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID })
    expect(seenByBot.tabs?.map((tab) => tab.id)).toEqual(expect.arrayContaining([person.browser.tabId, pages[1]]))
    // A handover thread is apart: it sees none of them.
    expect((await browser.views.view(HANDOVER, { viewId: 'v', connectionId: 'gui-window' })).tabs ?? []).toHaveLength(0)
    // The runs end with the bot's own lifecycle: their access goes, their pages stay listed.
    const before = notices.length
    bot.activationEnded({ botId, activationId: 'a-chat' })
    bot.activationEnded({ botId, activationId: 'a-run' })
    await expect.poll(async () => (await browser.dispatch({ execution: { profileId, threadId: HOME, runId: 'r-run', turnId: 'r-run', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'c' }, policy }, 'browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID })).ok, { timeout: 5_000 }).toBe(false)
    expect(bot.listed(botId)?.site).toBe(new URL(site.origin).host)
    const inventory = browser.hostTabs!.inventory({ owner: browser.hostOwnerOf(HOME)!, clientKey: 'check', access: 'read' })
    expect(inventory.tabs).toHaveLength(3)
    // A browser that confirms closes: the last page closing empties the entry, and the list is told.
    if (inventory.safeTabClose) {
      for (const tab of inventory.tabs) await browser.views.tab(HOME, 'view-desk', { op: 'close', tabId: tab.id }, 'gui-window')
      await expect.poll(() => bot.listed(botId), { timeout: 5_000 }).toBeUndefined()
      expect(notices.length).toBeGreaterThan(before)
    }
  }, 90_000)
})
