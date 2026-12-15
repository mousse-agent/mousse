import {
  BOT_BROWSER_FILES_METHOD,
  BOT_BROWSER_FRAME_EVENT,
  type BotBrowserFrameEvent,
  type BotBrowserHoldRequest,
  type BotBrowserSent,
  type BotBrowserTabRequest,
  type BotsBrowserMethod
} from '../../../shared/bots/personal/browser'
import { validateWatchedBrowserInput as validateBotBrowserInput, type WatchedBrowserPageSize } from '../../../shared/browser/watched'
import { localBotMethod, localBotMethods } from '../../../shared/bots/personal/methodTable'
import { browserNavigationUrl } from '../../../shared/browser/validation'
import { appWindowConnection, asDomainError, chosenPaths, holdRequest, isChooserId, isCount, isHoldId, isRequestId, isWatchId, pageSize, requireResumable, sentInputs, tabRequest, viewPlatform as platform } from '../../browser/viewer/watchedParams'
import type { HandlerContext } from '../../protocol/handlers'
import { DomainHandlerRegistry, DomainRpcError, domainObject } from '../../protocol/domainRegistry'
import { isBotId } from '../definitions/BotDefinitionStore'
import type { BotTabs } from './BotTabs'
import { BOT_METHODS } from '../../../shared/bots/personal/methodTable'

/**
 * The owner's view of each bot's browser (`bots.browser.*`): the live preview and the split view.
 * Profile-bound like the Bot UI's methods, exact keys, and none returns a session id or a path.
 * `watch` pushes pictures on the calling connection only (`bots.browser.frame`), and only to the
 * desktop app on this computer. Taking the browser over, and every input, is the desktop app's on
 * this computer alone too (`hold`, `send`, and an older app's `control`, `input` and `open`), and so
 * are a fresh picture (`get` with `frame`) and closing the browser. A hold is bound to the connection
 * that took it. `bots.browser.files` is the app's main process's alone: the renderer cannot call it.
 */

/** The browser's own methods; `bots.browser.files` is registered apart, below. */
const VIEW_METHODS = localBotMethods('browser').filter((method): method is BotsBrowserMethod => method !== BOT_BROWSER_FILES_METHOD)

function validate(method: BotsBrowserMethod, value: unknown): Record<string, unknown> {
  const p = domainObject(value ?? {}, ['profileId', ...localBotMethod(method).keys])
  if (!isBotId(p.botId)) throw new DomainRpcError('invalid_params', 'A bot id is required')
  if (p.viewId !== undefined && !isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'viewId must be an id')
  try {
    switch (method) {
      case 'bots.browser.get':
        if (p.frame !== undefined && typeof p.frame !== 'boolean') throw new DomainRpcError('invalid_params', 'frame must be true or false')
        break
      case 'bots.browser.control':
        if (p.control !== 'owner' && p.control !== 'bot') throw new DomainRpcError('invalid_params', 'control must be owner or bot')
        break
      case 'bots.browser.input':
        // An older app's input: files never come this way.
        p.input = validateBotBrowserInput(p.input)
        if ((p.input as { kind: string }).kind === 'files') throw new DomainRpcError('invalid_params', 'Files go through the hold\'s channel')
        break
      case 'bots.browser.open':
        if (p.url !== undefined) p.url = browserNavigationUrl(p.url)
        p.platform = platform(p.platform)
        break
      case 'bots.browser.watch':
        if (!isWatchId(p.watchId)) throw new DomainRpcError('invalid_params', 'A watch id is required')
        if (!isCount(p.width, 1, 10_000)) throw new DomainRpcError('invalid_params', 'width must be a number of pixels')
        if (!isCount(p.fps, 1, 60)) throw new DomainRpcError('invalid_params', 'fps must be a number of pictures a second')
        p.page = pageSize(p.page)
        break
      case 'bots.browser.unwatch':
        if (!isWatchId(p.watchId)) throw new DomainRpcError('invalid_params', 'A watch id is required')
        break
      case 'bots.browser.hold':
        if (!isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
        p.request = holdRequest(p.request)
        break
      case 'bots.browser.send':
        if (!isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
        if (!isHoldId(p.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
        p.inputs = sentInputs(p.inputs)
        break
      case 'bots.browser.tab':
        if (!isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
        p.request = tabRequest(p.request)
        break
      case 'bots.browser.resume':
        if (!isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
        if (!isHoldId(p.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
        if (!isRequestId(p.requestId)) throw new DomainRpcError('invalid_params', 'An ask id is required')
        break
      default:
        break
    }
  } catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw new DomainRpcError('invalid_params', error instanceof Error ? error.message : String(error))
  }
  return p
}

/** The calling connection, when it is the desktop app's own on this computer (pictures go, and input comes, through it alone). */
function ownerConnection(context: HandlerContext, what: string): ReturnType<typeof appWindowConnection> {
  return appWindowConnection(context, `Only the desktop app on this computer can ${what} a bot's browser.`)
}

function handle(context: HandlerContext, method: BotsBrowserMethod, p: Record<string, unknown>, browsers: BotTabs): Promise<unknown> {
  const botId = p.botId as string
  const view = (pending: Promise<Awaited<ReturnType<BotTabs['view']>>>) => pending.then((browser) => ({ browser }))
  switch (method) {
    case 'bots.browser.get': {
      // A fresh picture is the desktop app's alone; the state is anyone's in the profile who may read the bot.
      const connectionId = p.frame === true ? ownerConnection(context, 'watch').id : context.connection?.id
      return view(browsers.view(botId, { frame: p.frame === true, ...(p.viewId ? { viewId: p.viewId as string } : {}), ...(connectionId ? { connectionId } : {}) }))
    }
    case 'bots.browser.control': return view(browsers.control(botId, p.control as 'owner' | 'bot', ownerConnection(context, 'take over').id))
    case 'bots.browser.input': return view(browsers.input(botId, p.input as Parameters<BotTabs['input']>[1], ownerConnection(context, 'use').id))
    case 'bots.browser.open': {
      const connection = ownerConnection(context, 'open')
      return browsers.open(botId, p.url as string | undefined, { connectionId: connection.id, ...(p.viewId ? { viewId: p.viewId as string } : {}), ...(p.platform ? { platform: p.platform as 'mac' | 'other' } : {}) })
    }
    case 'bots.browser.close':
      ownerConnection(context, 'close')
      return view(browsers.close(botId))
    case 'bots.browser.hold':
      return browsers.hold(botId, p.viewId as string, p.request as BotBrowserHoldRequest, ownerConnection(context, 'take over').id)
    case 'bots.browser.send':
      return browsers.send(botId, p.viewId as string, p.holdId as string, p.inputs as BotBrowserSent[], ownerConnection(context, 'use').id)
    case 'bots.browser.resume': {
      // Only the ask this view's hold was shown on its page (the host refuses a browser that is not the pilot's).
      const connection = ownerConnection(context, 'answer the asks of')
      return browsers.view(botId, { viewId: p.viewId as string, connectionId: connection.id }).then((current) => {
        requireResumable(current, p.holdId as string, p.requestId as string)
        return browsers.resumeAsk(botId, p.viewId as string, p.holdId as string, p.requestId as string, connection.id)
      })
    }
    case 'bots.browser.tab':
      return browsers.tab(botId, p.viewId as string, p.request as BotBrowserTabRequest, ownerConnection(context, 'use the tabs of').id)
    case 'bots.browser.watch': {
      const connection = ownerConnection(context, 'watch')
      const emit = connection.emitConnectionEvent
      return view(browsers.watch(botId, p.watchId as string, {
        width: p.width as number,
        fps: p.fps as number,
        connectionId: connection.id,
        ...(p.viewId ? { viewId: p.viewId as string } : {}),
        ...(p.page ? { page: p.page as WatchedBrowserPageSize } : {}),
        ...(connection.lifetime ? { lifetime: connection.lifetime } : {}),
        emit: (event: BotBrowserFrameEvent) => emit(BOT_BROWSER_FRAME_EVENT, event)
      }))
    }
    case 'bots.browser.unwatch': {
      const connection = ownerConnection(context, 'watch')
      browsers.unwatch(botId, p.watchId as string, connection.id)
      return Promise.resolve({ ok: true })
    }
  }
}

/**
 * Bind once before server seal. The browsers come from the daemon's admitted profile, never a client path. Each method's
 * capability is its row's in `BOT_METHODS`: `watch` and `hold` tell the app what this daemon can do.
 */
export function registerBotBrowserMethods(domains: DomainHandlerRegistry, browsersForProfile: (profileId: string) => BotTabs | null | undefined | Promise<BotTabs | null | undefined>): void {
  for (const method of VIEW_METHODS) {
    domains.register({
      method, refs: BOT_METHODS[method].refs,
      scope: 'profile',
      capability: localBotMethod(method).capability,
      validate: (params) => validate(method, params),
      async handle(context, params, binding) {
        const browsers = await browsersForProfile(binding!.profileId)
        if (!browsers) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable in this profile.')
        try {
          return await handle(context, method, params, browsers)
        } catch (error) {
          throw asDomainError(error)
        }
      }
    })
  }
  // The files the person chose in this computer's own file dialog, from the app's main process (the
  // renderer's request bridge does not offer this method): a one-time token for the hold's `files` input.
  domains.register({
    method: BOT_BROWSER_FILES_METHOD, refs: BOT_METHODS[BOT_BROWSER_FILES_METHOD].refs,
    scope: 'profile',
    capability: localBotMethod(BOT_BROWSER_FILES_METHOD).capability,
    validate: (params): Record<string, unknown> => {
      const p = domainObject(params ?? {}, ['profileId', ...localBotMethod(BOT_BROWSER_FILES_METHOD).keys])
      if (!isBotId(p.botId)) throw new DomainRpcError('invalid_params', 'A bot id is required')
      if (!isWatchId(p.viewId)) throw new DomainRpcError('invalid_params', 'A view id is required')
      if (!isHoldId(p.holdId)) throw new DomainRpcError('invalid_params', 'A hold id is required')
      if (p.chooserId !== undefined && !isChooserId(p.chooserId)) throw new DomainRpcError('invalid_params', 'A picker id is a whole number')
      return { ...p, paths: chosenPaths(p.paths) }
    },
    async handle(context, params, binding) {
      const browsers = await browsersForProfile(binding!.profileId)
      if (!browsers) throw new DomainRpcError('bots_unavailable', 'Bots are unavailable in this profile.')
      const connection = ownerConnection(context, 'give files to')
      try {
        return await browsers.chooseFiles(params.botId as string, params.viewId as string, params.holdId as string, params.paths as string[], connection.id, undefined,
          typeof params.chooserId === 'number' ? { chooser: params.chooserId } : {})
      } catch (error) {
        throw asDomainError(error)
      }
    }
  })
}
