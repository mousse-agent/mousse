/**
 * The host browser tabs pilot (#3182) through the profile browser service's own entry points, on the real managed worker
 * and a localhost page, with no window: the agent's tools (`MmsBrowserService.dispatch`, with the run's policy) and the
 * person's view (`ThreadBrowsers` view, watch, tab, hold, send), as `browser.view.*` calls them.
 *
 * The sequence: a person opens A before any run; a run finds A and fills a field there, and opens B without moving the
 * person's view; a second run gets its own default tab and cannot use the first run's; the person watches A, takes it,
 * navigates it and lets go; agents never close the person's page; a run closes its own page; ending one run leaves the
 * other working. Skipped without managed Chromium.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { ExecutionPolicyService } from '../src/mms/execution/ExecutionPolicyService'
import { browserToolCapability } from '../src/mms/orchestrator/browser/tools'
import { BROWSER_AUTOMATION_TOOLS } from '../src/shared/browser/automation'
import { ensureManagedChrome } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '88888888-8888-4888-8888-888888888888'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const tools = [...BROWSER_AUTOMATION_TOOLS]
const policy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...tools], allowedCapabilities: [...new Set(tools.map(browserToolCapability))], allowedEffects: ['read', 'external'], maxToolCalls: 500, maxElapsedMs: 600_000 })

describe('pilot activation', () => {
  it('is off unless the environment lists threads, and then admits only those (a bot home by its thread)', () => {
    expect(hostBrowserPilotFromEnv({})).toEqual({})
    const pilot = hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: ' t1, t2 ' }).hostBrowserPilot!
    expect([pilot.isPilotOwner('thread_t1'), pilot.isPilotOwner('bot_t2'), pilot.isPilotOwner('thread_t3')]).toEqual([true, true, false])
  })
})
