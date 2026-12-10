import type { MmsBrowserService } from '../../../src/mms/browser/MmsBrowserService'
import type { ExecutionPolicySnapshot } from '../../../src/shared/execution/types'
import { ExecutionPolicyService } from '../../../src/mms/execution/ExecutionPolicyService'
import { BROWSER_AUTOMATION_TOOLS, type BrowserToolContext } from '../../../src/shared/browser/automation'
import type { ThreadBrowserFrameEvent } from '../../../src/shared/browser/threadView'
import type { WatchedBrowserHoldRequest, WatchedBrowserPageSize, WatchedBrowserSent, WatchedBrowserTabRequest } from '../../../src/shared/browser/watched'

/**
 * A person's view of one thread's browser without a window (`ThreadBrowsers`, through `MmsBrowserService.views`), as
 * the viewer tests drive it: a page opens (`open`), and the view takes the browser over, watches
 * it, sends input and chooses files. Every call is on `connectionId` (default `local`).
 */
export function threadView(browser: MmsBrowserService, input: { profileId: string; threadId: string; policy: ExecutionPolicySnapshot; vision?: boolean }) {
  const { profileId, threadId, policy } = input
  /** The thread's agent: it opens the session the view follows. */
  const agent: BrowserToolContext = {
    execution: { profileId, threadId, turnId: 'agent', actor: { kind: 'main' }, source: 'schedule', policySnapshotId: policy.id, cancellationId: 'agent' },
    policy,
    target: { backend: 'managed-chromium' },
    ...(input.vision ? { vision: true } : {})
  }
  /** The person, for the page they load themselves. */
  const personPolicy = new ExecutionPolicyService().snapshot(profileId, { allowedTools: [...BROWSER_AUTOMATION_TOOLS], allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action'], allowedEffects: ['read', 'external'], maxToolCalls: 1_000, maxElapsedMs: 600_000 })
  const person: BrowserToolContext = {
    execution: { profileId, threadId, turnId: 'person', actor: { kind: 'main' }, source: 'gui', policySnapshotId: personPolicy.id, cancellationId: 'person' },
    policy: personPolicy,
    target: { backend: 'managed-chromium' }
  }
  const views = browser.views
  return {
    agent,
    /** The thread's open session. */
    sessionId: (): string => browser.sessions.listThreadSessions({ profileId, threadId })[0]!.id,
    /**
     * Opens `url`: the agent opens it; with `viewId`, the agent opens a blank page, that view takes the browser over,
     * and `url` loads as the person's own page (as a person opens a page to sign in).
     */
    async open(url: string, view: { viewId?: string; platform?: 'mac' | 'other'; connectionId?: string } = {}) {
      const opened = await browser.dispatch(agent, 'browser_open', view.viewId ? {} : { url })
      if (!opened.ok) throw new Error(opened.error.message)
      if (!view.viewId) return { browser: await views.view(threadId, { connectionId: view.connectionId ?? 'local' }) }
      const held = await views.hold(threadId, view.viewId, { op: 'take', ...(view.platform ? { platform: view.platform } : {}) }, view.connectionId ?? 'local')
      const sessionId = opened.value.session!.id
      const tabId = opened.value.observation?.tabId
      await browser.sessions.humanInput(person, { sessionId, ...(tabId ? { tabId } : {}), input: { kind: 'navigate', url } })
      return held
    },
    view: (options: { viewId?: string; connectionId?: string } = {}) => views.view(threadId, { connectionId: 'local', ...options }),
    watch: (watchId: string, watch: { width: number; fps: number; connectionId: string; viewId?: string; page?: WatchedBrowserPageSize; lifetime?: AbortSignal; emit(event: ThreadBrowserFrameEvent): Promise<void> }) =>
      views.watch(threadId, watchId, watch),
    unwatch: (watchId: string, connectionId: string) => views.unwatch(threadId, watchId, connectionId),
    hold: (viewId: string, request: WatchedBrowserHoldRequest, connectionId = 'local') => views.hold(threadId, viewId, request, connectionId),
    send: (viewId: string, holdId: string, inputs: WatchedBrowserSent[], connectionId = 'local') => views.send(threadId, viewId, holdId, inputs, connectionId),
    tab: (viewId: string, request: WatchedBrowserTabRequest, connectionId = 'local') => views.tab(threadId, viewId, request, connectionId),
    chooseFiles: (viewId: string, holdId: string, paths: string[], connectionId = 'local') => views.chooseFiles(threadId, viewId, holdId, paths, connectionId)
  }
}

/**
 * Whether the latest picture a view was sent shows `url` as the page there now: the view's address (`tab`, from the
 * watch's answer or an update since) is `url`, and the picture names the same page, as the app checks before it lets a
 * person act on it. Until then the picture may be of the page before (it shows while the new page paints), and input
 * made on it is refused as made on another page.
 */
export function showsPage(url: string, answer: { tab?: { url: string; pageKey?: string } }, events: ThreadBrowserFrameEvent[]): boolean {
  let tab = answer.tab
  let frame: ThreadBrowserFrameEvent['frame']
  for (const event of events) {
    if (event.tab) tab = event.tab
    if (event.frame) frame = event.frame
  }
  return tab?.url === new URL(url).href && frame?.pageKey !== undefined && frame.pageKey === tab.pageKey
}
