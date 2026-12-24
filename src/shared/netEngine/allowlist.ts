import { ROUTED_METHODS, routedNetMethod } from '../bridge/routed'
import { REMOTE_BOT_METHOD_NAMES } from '../bots/personal/methodTable'
import { BROWSER_METHODS } from '../browserView'
import { ACCESS_LOWER_METHOD } from '../net/local'
import { UPDATE_NET_METHODS } from '../remoteUpdates'
import { PHONE_SPEECH_METHODS } from '../speechRelay'

/**
 * The maximum set of daemon methods an engine pairing may call on this computer: the routed thread,
 * terminal and editor calls, the routed transport it needs (pages, staging), the request artifacts
 * that staging uses, `net.info` for version negotiation, speech management and synthesis/transcription, and the
 * owner's personal bots (every remote row of `BOT_METHODS`), held to the device's bot level and each
 * bot's Devices in `remoteBotMethods`' one gate. What a device follows live (`mousse.sub`) is no method. Spaces and agent chats are not on it
 * (Teams).
 */
export const ENGINE_OWNER_METHODS: ReadonlySet<string> = new Set([
  // The editor rows (the folder a remote editor opens, the ask to allow one) are held to the engine editor refusal
  // too (`NetEngineService.authorizeEngine`); their tunnels ride `mousse.tunnel` (Phase 1b §9.2).
  ...Object.keys(ROUTED_METHODS).map(routedNetMethod),
  routedNetMethod('page'),
  routedNetMethod('stage.open'),
  routedNetMethod('stage.part'),
  routedNetMethod('send.open'),
  'bridge.artifacts.open',
  'net.info',
  // What this computer lets the pairing do here (its Devices summary), and a dispatched agent task (§9.1).
  'bridge.access.mine',
  // Taking away some of it itself, never adding.
  ACCESS_LOWER_METHOD,
  'bridge.dispatch',
  // Updating this computer from a paired one; held to Full control by `checkNodePolicy`.
  ...UPDATE_NET_METHODS,
  // Remote speech settings management and TTS/STT service calls (`speech` access class).
  ...Object.values(PHONE_SPEECH_METHODS),
  // The owner's personal bots on this computer, apart from thread sharing.
  ...REMOTE_BOT_METHOD_NAMES,
  // The browser of a thread or a bot here, each held to its own access (`BrowserScope.admit`).
  ...BROWSER_METHODS
])
