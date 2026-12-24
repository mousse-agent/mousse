import { NetError } from '../../../shared/net'
import { botLevelReaches, type BotLevel } from '../../../shared/net/local'
import type { RoutedReply } from '../../../shared/bridge/routed'
import {
  browserTarget, isHoldId, isRecord, isRequestId, isWatchId, only, sentInputs, viewHoldRequest, viewTabRequest,
  type BrowserMethod, type BrowserTarget
} from '../../../shared/browserView'
import type { RpcCaller, RpcMethod } from '../../net/contracts'
import type { BotReachPort } from '../../protocol/botReachPort'
import { readAs, type BrowserScope, type BrowserViews } from './browserViews'

/**
 * The calls another computer or a phone makes to a browser here (`browser.get`, `hold`, `send`, `tab`, `resume`). Who may
 * is the browser's own question (`BrowserScope.admit`, read on every call): a call names a thread or a bot, and the two
 * have different rules. None is kept on disk: a hold is renewed, and each input carries a number applied once.
 */
export function browserMethods(views: BrowserViews): RpcMethod[] {
  const row = <T>(
    method: BrowserMethod,
    keys: readonly string[],
    read: (params: Record<string, unknown>) => T,
    run: (on: BrowserTarget, params: T, caller: RpcCaller, signal: AbortSignal) => Promise<unknown>
  ): RpcMethod => ({
    method,
    family: 'bridge',
    capability: 'read',
    mutating: false,
    ephemeral: true,
    validate: (value) => readAs(() => {
      if (!isRecord(value) || !only(value, ['threadId', 'botId', ...keys])) throw new Error('Unknown key')
      return { on: browserTarget(value), params: read(value) }
    }),
    handle: async (value, { caller, signal }) => {
      const { on, params } = value as { on: BrowserTarget; params: T }
      try {
        return { ok: true, result: await run(on, params, caller, signal) } satisfies RoutedReply
      } catch (error) {
        // What the person asked can't be done now: said with its words. Anything else is the call's own failure.
        const reason = error instanceof NetError && error.code === 'conflict' ? (error.details as { reason?: string } | undefined)?.reason : undefined
        if (!reason) throw error
        return { ok: false, error: { code: reason, message: (error as Error).message } } satisfies RoutedReply
      }
    }
  })
  const view = (params: Record<string, unknown>): string => id(params.viewId, isWatchId, 'A view id is required')
  return [
    row('browser.get', ['viewId'], (p) => (p.viewId === undefined ? undefined : view(p)), (on, viewId, caller, signal) => views.get(caller, on, viewId, signal)),
    row('browser.hold', ['viewId', 'request'], (p) => ({ viewId: view(p), request: viewHoldRequest(p.request) }), (on, p, caller, signal) => views.hold(caller, on, p.viewId, p.request, signal)),
    row('browser.tab', ['viewId', 'request'], (p) => ({ viewId: view(p), request: viewTabRequest(p.request) }), (on, p, caller, signal) => views.tab(caller, on, p.viewId, p.request, signal)),
    row('browser.send', ['viewId', 'holdId', 'inputs'], (p) => ({ viewId: view(p), holdId: holdId(p), inputs: sentInputs(p.inputs) }), (on, p, caller, signal) => views.send(caller, on, p.viewId, p.holdId, p.inputs, signal)),
    row('browser.resume', ['viewId', 'holdId', 'requestId'], (p) => ({ viewId: view(p), holdId: holdId(p), requestId: id(p.requestId, isRequestId, 'An ask id is required') }), (on, p, caller, signal) => views.resume(caller, on, p.viewId, p.holdId, p.requestId, signal))
  ]
}

function id(value: unknown, check: (value: unknown) => value is string, wanted: string): string {
  if (!check(value)) throw new Error(wanted)
  return value
}
const holdId = (params: Record<string, unknown>): string => id(params.holdId, isHoldId, 'A hold id is required')

/**
 * A bot's browser: the tabs of its own threads. Watching needs Use here and the bot within the device's reach, taking
 * and using it Full; a bot that is not there and one out of reach answer alike.
 */
export function botBrowserScope(options: {
  /** Throws when the bot is not there. */
  bot(botId: string): void
  owns(botId: string, threadId: string): boolean
  reach: Pick<BotReachPort, 'level' | 'canReach' | 'onChange'>
  /** A device this computer blocked: Off here, whatever its bot level says. */
  blocked(node: string): boolean
}): BrowserScope {
  const gone = (): NetError => new NetError('stream_unknown', 'This bot is gone.')
  const refused = (reason: string, message: string): NetError => new NetError('forbidden', message, { details: { reason } })
  return {
    owns: options.owns,
    admit: ({ node }, botId, to) => {
      let level: BotLevel = 'off'
      try {
        if (!options.blocked(node)) level = options.reach.level(node)
      } catch {
        // Unread is off.
      }
      if (level === 'off') throw refused('bots_off', "This computer doesn't let this device reach its bots.")
      if (!options.reach.canReach(botId, node)) throw gone()
      try {
        options.bot(botId)
      } catch {
        throw gone()
      }
      if (to === 'use' && !botLevelReaches(level, 'full')) throw refused('bots_full_needed', 'This computer lets this device use its bots, not take over their browser. That needs Full control here.')
    },
    onChange: (listener) => options.reach.onChange(listener),
    empty: 'The bot has no page open.',
    // A bot's tabs are its own runs': a device shows one, or closes one (#3170); it opens none of its own.
    tabOps: ['show', 'close']
  }
}
