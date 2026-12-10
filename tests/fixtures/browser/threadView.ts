import type { MmsBrowserService } from '../../../src/mms/browser/MmsBrowserService'
import type { ExecutionPolicySnapshot } from '../../../src/shared/execution/types'
import type { BrowserToolContext } from '../../../src/shared/browser/automation'
import type { ThreadBrowserFrameEvent } from '../../../src/shared/browser/threadView'
import type { WatchedBrowserHoldRequest, WatchedBrowserPageSize, WatchedBrowserSent, WatchedBrowserTabRequest } from '../../../src/shared/browser/watched'

/**
 * A person's view of one thread's browser without a window (`ThreadBrowsers`, through `MmsBrowserService.views`), as
 * the viewer tests drive it: the thread's agent opens a page (`open`), and the view takes the browser over, watches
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
  const views = browser.views
  return {
    agent,
    /** The thread's open session. */
    sessionId: (): string => browser.sessions.listThreadSessions({ profileId, threadId })[0]!.id,
    /** The agent opens `url`; with `viewId`, that view then takes the browser over. */
    async open(url: string, view: { viewId?: string; platform?: 'mac' | 'other'; connectionId?: string } = {}) {
      const opened = await browser.dispatch(agent, 'browser_open', { url })
      if (!opened.ok) throw new Error(opened.error.message)
      if (!view.viewId) return { browser: await views.view(threadId, { connectionId: view.connectionId ?? 'local' }) }
      return views.hold(threadId, view.viewId, { op: 'take', ...(view.platform ? { platform: view.platform } : {}) }, view.connectionId ?? 'local')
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
