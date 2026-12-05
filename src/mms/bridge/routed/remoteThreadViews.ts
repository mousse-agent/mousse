import type { NodeId } from '../../../shared/net'
import { BROWSER_VIEW_FRAME_EVENT, type ThreadBrowserView } from '../../../shared/browser/threadView'
import type { WatchedBrowserPageSize } from '../../../shared/browser/watched'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { ThreadViewWatch } from '../remote/RemoteThreadBrowsers'
import { RemoteViews, type RemoteViewInput, type RemoteViewWindow, type RemoteViewsOptions } from './remoteViews'

/**
 * This computer's windows watching the browser of a thread agent on another computer (issue #2706): a thread there
 * whose agent opened a browser without a window shows it here as it would there, in its Browser panel and its chat's
 * preview. Each view a window shows has one stream to that computer (`RemoteViews`), a `mousse.rpc` stream of the
 * thread's lane opened as bulk; pictures go on to the window as `browser.view.frame` under the thread's qualified id.
 * The page is laid out at the window's size (`page`), as a window on that computer lays it out.
 */

export type ThreadViewWindow = RemoteViewWindow

export interface ThreadViewInput extends RemoteViewInput {
  page?: WatchedBrowserPageSize
}

/** What an older computer, which has no thread views, says. */
export const threadViewOutdated = (computer: { name: string }): DomainRpcError =>
  new DomainRpcError('incompatible_peer', `Update Mousse on ${computer.name} to watch its threads' browsers here.`)

/** What an older computer, which takes no files for its threads' pages (`browser.view.files`), says. */
export const pageFilesOutdated = (computer: { node: string; name: string }): DomainRpcError =>
  new DomainRpcError('computer_outdated', `Update Mousse on ${computer.name} to give its pages files.`, { node: computer.node, name: computer.name, method: 'browser.view.files' })

export class RemoteThreadViews extends RemoteViews<ThreadViewInput, ThreadBrowserView> {
  constructor(options: RemoteViewsOptions) {
    super(options, {
      watch: (threadId, input) => ({
        t: 'browser.watch',
        threadId,
        watchId: input.watchId,
        width: input.width,
        fps: input.fps,
        ...(input.viewId ? { viewId: input.viewId } : {}),
        ...(input.page ? { page: input.page } : {}),
        acks: 1
      }) satisfies ThreadViewWatch,
      // A thread's browser names no thread, project or bot: its state goes to the window as it came.
      answer: (_node, browser) => ({ browser: browser as ThreadBrowserView }),
      event: BROWSER_VIEW_FRAME_EVENT,
      field: 'threadId',
      outdated: threadViewOutdated
    })
  }
}
