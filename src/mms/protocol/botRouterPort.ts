import type { PictureInfo } from '../../shared/pictureInfo'
import type { BotGrantApi, BotOfferApi } from '../../shared/bots/personal/offers'
import type { BotSummary } from '../../shared/bots/personal/chat'
import type { BotComputerChoice, BotElsewhereComputer } from '../../shared/bots/personal/methods'
import type { BotTransferResult } from '../../shared/bots/personal/transfer'
import type { BotFolderListing, RemoteBotFileInfo } from '../../shared/bots/personal/remoteFiles'
import type { RemoteBotBrowserControl, RemoteBotBrowserControlParams, RemoteBotBrowserViewResult } from '../../shared/bots/personal/remoteBrowser'
import type { HandlerContext } from './handlers'
import type { RemoteAppletIds, RemoteAppletOpened } from '../bridge/routed/remoteBotApplets'

/**
 * What the protocol handlers need from the router that sends a window's call about a bot of another of the user's
 * computers to that computer (`bridge/routed/BotRouter.ts`). Composed with Bridge; a profile without it runs every bot
 * call here.
 */
export interface BotRouterPort {
  /**
   * Runs a bot call on the computer it names (a qualified `botId`, or `node` for a call that names a computer and no
   * bot). `undefined` means the call is for this computer: the handlers run it. Throws a `DomainRpcError` for a refusal.
   */
  dispatch(ctx: HandlerContext, method: string, params: unknown): Promise<{ result: unknown } | undefined>
  /**
   * A window keeps (or lets go of) a bot's chat in view. For a bot of another computer its chat stream is open while at
   * least one window shows it; for a bot of this computer there is nothing to do.
   */
  focus(ctx: HandlerContext, botId: string, focused: boolean): Promise<{ routed: boolean; focused: boolean }>
  /** The other computers' bots a window lists beside this computer's own (`bots.remote.list`), from what is kept here. */
  list(ctx: HandlerContext): BotSummary[]
  /** The other computers where this one has Full (New bot's "Lives on"), from what is kept here. */
  computers?(ctx: HandlerContext): BotElsewhereComputer[]
  /** Every other paired computer with its online and Full-bot-access state (for transfer UI). */
  allComputers?(ctx: HandlerContext): BotComputerChoice[]
  /** Other paired computers for this computer's local bot model choices (no window context required). */
  otherComputers?(): Array<{ node: string; name: string; online: boolean; fullBotAccess: boolean }>
  /** Whether this computer currently has Full on `node` (and it is online). */
  hasFullBotAccess?(node: string): boolean
  /** Moves a personal bot from its current computer (local or remote) to `targetNode` (`'this_computer'` or a node id). */
  transfer?(ctx: HandlerContext, botId: string, targetNode: string): Promise<BotTransferResult>
  /**
   * A file a bot of another computer's chat shows (`bots.remote.file`): its copy on this computer, read from the bot's
   * files folder there when there is none or it changed. `path` is its place in that folder; `messageId`, the message
   * that hands it (a copy read for another message is read again unless that computer's content hash matches it).
   */
  file(ctx: HandlerContext, botId: string, path: string, hash?: string, width?: number, messageId?: string): Promise<{ path: string; name: string; size: number; info?: PictureInfo }>
  /** How large such a file is and how it starts (`bots.remote.fileInfo`), from its first page there. */
  fileInfo?(ctx: HandlerContext, botId: string, path: string): Promise<RemoteBotFileInfo>
  /**
   * One folder of the files folder of a bot of another computer (`bots.remote.files`), read there with `bots.files.list`
   * as far as that computer lets this one reach the bot. `path` is its place in that folder, '' for the folder itself.
   */
  folder?(ctx: HandlerContext, botId: string, path: string): Promise<BotFolderListing>
  /** The picture of another computer's bot browser, once something is new (`bots.remote.browserView`). Never cached or stored. */
  browserView?(ctx: HandlerContext, botId: string, tabId?: string): Promise<RemoteBotBrowserViewResult>
  /** Ephemeral take/release/input on another computer's bot browser (`bots.remote.browserControl`). Never retried. */
  browserControl?(ctx: HandlerContext, input: RemoteBotBrowserControlParams): Promise<RemoteBotBrowserControl>
  /**
   * A picture from the web a message of a bot of another computer shows (`bots.remote.webPicture`): its copy on this
   * computer by the content hash the message gives, read from the bot's computer for that message when there is none.
   */
  webPicture?(ctx: HandlerContext, botId: string, messageId: string, src: string, hash?: string, width?: number): Promise<{ path: string; name: string; size: number; info?: PictureInfo }>
  /**
   * An applet a message of a bot of another computer shows (`bots.remote.applet`): its source and saved state, read
   * there; while that computer is away, the copy kept here, `readOnly`.
   */
  applet?(ctx: HandlerContext, botId: string, ids: RemoteAppletIds): Promise<RemoteAppletOpened>
  /** Saves such an applet's state on the bot's computer (`bots.remote.appletState`); refused at once while it is away. */
  appletSave?(ctx: HandlerContext, botId: string, ids: RemoteAppletIds, state: unknown): Promise<{ saved: true }>
  /** Send on a message a bot of another computer offered for a bot here (`bots.remote.offerSend`, issue #2490). */
  offerSend?(ctx: HandlerContext, input: BotOfferApi['bots.remote.offerSend']['params']): Promise<BotOfferApi['bots.remote.offerSend']['result']>
  /** The bots here an offer may go to, and which offers of one chat are kept here (`bots.remote.offerState`). */
  offerState?(ctx: HandlerContext, input: BotOfferApi['bots.remote.offerState']['params']): BotOfferApi['bots.remote.offerState']['result']
  /** "Allow for this chat": opens the chat's grant (`bots.remote.grantOpen`, issue #2490 stage 2). */
  grantOpen?(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantOpen']['params']): Promise<BotGrantApi['bots.remote.grantOpen']['result']>
  /** End access (`bots.remote.grantEnd`). */
  grantEnd?(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantEnd']['params']): BotGrantApi['bots.remote.grantEnd']['result']
  /** The chat's grant as a window sees it (`bots.remote.grantState`). */
  grantState?(ctx: HandlerContext, input: BotGrantApi['bots.remote.grantState']['params']): Promise<BotGrantApi['bots.remote.grantState']['result']>
}
