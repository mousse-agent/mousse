import { REMOTE_BOT_METHOD_NAMES } from '../../shared/bots/personal/methodTable'
import type { LiveKind } from '../../shared/bridge/live'
import { ROUTED_METHODS, ROUTED_TRANSPORT_METHODS, THREAD_VIEW_STREAM_METHOD, routedNetMethod } from '../../shared/bridge/routed'
import type { TunnelKind } from '../../shared/net/tunnel'
import { PHONE_SPEECH_METHODS } from '../../shared/speechRelay'
import { VOICE_LEARNING_REMOTE_METHODS } from '../../shared/voiceLearning'
import { BRIDGE_REMOTE_METHODS } from '../bridge/remote/capabilities'

/**
 * Everything another computer can open here, by name (`docs/plans/access-by-person.md`): a method declared for other
 * computers, a live view, a tunnel. The gate (`PersonAccess`) lets a name through for whoever has Full, unless it is in
 * one of the other three lists. A name in none of them can't be opened at all, and a test holds that against all a real
 * daemon serves (`tests/access/gate.test.ts`).
 */

/** The name of a live view, by its subject. */
export const VIEW_NAMES: Readonly<Record<LiveKind, string>> = {
  lists: 'routed.view.lists',
  thread: 'routed.view.thread',
  terminal: 'routed.view.terminal',
  bots: 'bots.view.bots',
  bot: 'bots.view.bot'
}
/** The name of a tunnel, by its kind. */
export const TUNNEL_NAMES: Readonly<Record<TunnelKind, string>> = {
  ssh: 'routed.editor.open',
  'ssh.check': 'routed.editor.check',
  loopback: 'routed.browser.open'
}
/** Watching a bot's browser. */
export const BOT_BROWSER_WATCH = 'bots.browser.stream'

/** The older networking (`net`), or the engine. */
export type AccessNetwork = 'net' | 'engine'

/** Moving the keeper role of the older networking: signed by the user's own keys, and never a thread's or a bot's. */
const KEEPER = ['ready', 'import', 'activate', 'ack', 'retirement'].map((step) => `authority.transfer.${step}`)
/** The exchange in which two computers say what each lets the other do, and ask for more. */
const EXCHANGE = ['access.open', 'access.state', 'access.watch', 'pairback']

const BOTH = [
  'net.info',
  'bridge.access.mine',
  'update.prepare',
  'update.status',
  'update.install',
  'update.cancel',
  // The method an artifact is for is asked about again, by its own name, whenever the artifact is opened or read.
  'bridge.artifacts.open',
  'bridge.dispatch',
  ...Object.values(PHONE_SPEECH_METHODS),
  ...Object.values(VOICE_LEARNING_REMOTE_METHODS),
  ...REMOTE_BOT_METHOD_NAMES,
  ...[...Object.keys(ROUTED_TRANSPORT_METHODS), ...Object.keys(ROUTED_METHODS)].map(routedNetMethod)
]
export const REACHABLE: Readonly<Record<AccessNetwork, ReadonlySet<string>>> = {
  net: new Set([
    ...BOTH,
    ...KEEPER,
    'net.direct.endpoints',
    'net.nodeKinds',
    TUNNEL_NAMES.ssh,
    TUNNEL_NAMES['ssh.check'],
    ...Object.keys(BRIDGE_REMOTE_METHODS)
  ]),
  engine: new Set([...BOTH, ...EXCHANGE, ...Object.values(VIEW_NAMES), ...Object.values(TUNNEL_NAMES), THREAD_VIEW_STREAM_METHOD, BOT_BROWSER_WATCH])
}

/** Knowing each other and asking for access: passes for everybody, Off too. */
export const HANDSHAKE: ReadonlySet<string> = new Set(['net.info', 'bridge.access.mine', ...KEEPER, ...EXCHANGE])

/**
 * What somebody who may only read opens. Each is answered from `ReaderView`, never by what answers the owner, so a name
 * added here needs its answer there too.
 */
const READ_CALLS = ['projects.list', 'threads.list', 'threads.get', 'threads.search', 'thread.snapshot', 'thread.messages'] as const
const READ_ROWS = [...READ_CALLS, 'thread.handedFile', 'runs.list', 'subagents.list', 'tasks.list'] as const
export type ReadCall = (typeof READ_ROWS)[number]
export const READS: ReadonlySet<string> = new Set([
  ...READ_CALLS,
  ...READ_ROWS.map(routedNetMethod),
  // The next page of an answer too long for one.
  'reply.page',
  routedNetMethod('page'),
  VIEW_NAMES.lists,
  VIEW_NAMES.thread
])
export const isReadCall = (method: string): method is ReadCall => (READ_ROWS as readonly string[]).includes(method)

/**
 * From one of the owner's own computers or phones alone: changing people, their levels, whose a computer is and
 * the ways to it, and Voice Learning, which sends what the owner said to a model.
 */
export const OWNER_ONLY: ReadonlySet<string> = new Set([
  ...['people.place', 'people.change', 'people.ends', 'people.remove', 'people.let', 'people.clearRules', 'devices.way'].map(routedNetMethod),
  ...Object.values(VOICE_LEARNING_REMOTE_METHODS)
])
