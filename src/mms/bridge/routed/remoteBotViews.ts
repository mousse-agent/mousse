import type { NodeId } from '../../../shared/net'
import { BOT_BROWSER_FRAME_EVENT, type BotBrowserView } from '../../../shared/bots/personal/browser'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { BotViewWatch } from '../remote/RemoteBotBrowsers'
import { qualifyBotResult } from './botIds'
import { RemoteViews, type RemoteViewInput, type RemoteViewWindow, type RemoteViewsOptions } from './remoteViews'

/**
 * This computer's windows watching the browser of a bot on another computer (`docs/plans/remote-bots.md`, live view).
 *
 * Each view a window shows has one `mousse.botview` stream to the bot's computer (`RemoteViews`). Pictures go on to
 * the window as `bots.browser.frame`, the same event as a bot of this computer's, under the bot's qualified id. It uses
 * the bot places of the connection, so it never takes a thread's (the engine counts it as bulk, behind bot chat and
 * calls).
 */

/** The window a view shows in: its connection to this daemon. */
export type BotViewWindow = RemoteViewWindow

export interface RemoteBotViewsOptions extends RemoteViewsOptions {
  /** Opens a `mousse.botview` stream to `node`; throws when it is not connected. */
  open(node: NodeId): ReturnType<RemoteViewsOptions['open']>
}

export class RemoteBotViews extends RemoteViews<RemoteViewInput, BotBrowserView> {
  constructor(options: RemoteBotViewsOptions) {
    super(options, {
      watch: (botId, input) => ({ t: 'watch', botId, watchId: input.watchId, width: input.width, fps: input.fps, ...(input.viewId ? { viewId: input.viewId } : {}), acks: 1 }) satisfies BotViewWatch,
      answer: (node, browser) => qualifyBotResult(node, { browser }) as { browser: BotBrowserView },
      event: BOT_BROWSER_FRAME_EVENT,
      field: 'botId',
      outdated: (computer) => new DomainRpcError('incompatible_peer', `Update Mousse on ${computer.name} to watch its bots' browsers.`)
    })
  }
}
