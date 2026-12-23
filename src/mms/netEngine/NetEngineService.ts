import { commonAccess, verifiedRoutes } from '../../shared/netEngine/verifiedRoutes'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { ComputerResetUnfinished, type ComputerIdentity } from '../identity/computer'
import { helloProofPort } from './helloProof'
import { EngineComputers } from './computers'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { NetError } from '../../shared/net/errors'
import { newId, type BlobId, type NodeCapability, type NodeId, type StoredRecord, type StreamId } from '../../shared/net'
import type { BridgeAccessThere, BridgeNodePolicy, BridgeReach } from '../../shared/net/local'
import { methodAccess } from '../../shared/net/accessClasses'
import { ENGINE_OWNER_METHODS } from '../../shared/netEngine/allowlist'
import { isBotStreamKind, THREAD_VIEW_STREAM_METHOD } from '../../shared/bridge/routed'
import {
  GRANT_WAYS,
  grantWays as readGrantWays,
  isNetEngineWay,
  type DeviceWay,
  type GrantWay,
  type NetEngineDevice,
  type NetEngineEnded,
  type NetEngineInbound,
  type NetEngineInviteApproval,
  type NetEngineJoinCheck,
  type NetEngineJoinPreview,
  type NetEngineJoinProbe,
  type NetEngineReach,
  type NetEnginePlusAddress,
  type NetEngineStatus,
  type NetEngineWayReadiness
} from '../../shared/netEngine/local'
import { accessLowered, accessPreset, type AccessPresetFields } from '../../shared/net/accessPresets'
import {
  ownerRoute,
  parseRoute,
  relayDestination,
  relayText,
  routeClass,
  routeText,
  ticketDestinations,
  type RouteClass, QUIC_ROUTE, storedRoute, storedRoutes
} from '../../shared/netEngine/routes'
import type { BridgeProfileService } from '../bridge/BridgeProfileService'
import type { EngineDirectoryPort, PeerRow } from '../bridge/peers'
import { askAccessThere } from '../net/askAccessThere'
import { checkNodePolicy } from '../net/checkNodePolicy'
import type { EngineCaller, RpcMethod } from '../net/contracts'
import type { NetRuntime, NetService } from '../net/NetService'
import {
  ENGINE_PRESENCE_TABLE,
  ensurePresenceTable,
  parsePeerInfo,
  PeerPresence,
  versionStanding
} from '../net/presence'
import { mousseVersion } from '../appVersion'
import { type NodePolicy, type NodePolicyChange } from '../net/store/nodePolicy'
import {
  engineLimitProblems,
  engineLimits,
  packagedBuild
} from './limits'
import { EngineSessions, pathPriority } from './sessions'
import { ComputerStatusBook, type ComputerStatus } from './computerStatus'
import { deviceStateOf } from '../../shared/netEngine/computerStatus'
import type { BridgeClient, EngineClient } from './session/client'
import type { UpdateThereParams } from '../updates/askUpdate'
import { reachForEditor, updateThereGated, type StatusGate } from './gatedCalls'
import { LOOPBACK_TUNNEL_FEATURE } from '../../shared/net/tunnel'
import type { LoopbackClientTunnel, LoopbackTarget } from './loopback'
import { ACCESS_CHANGES_FEATURE, type EngineConnection, type EngineStream } from './session/transport'
import { AppChannel, helperCode, type AppPipe } from './helper/appChannel'
import { EngineHelper, deviceRoute, isDirectClient } from './helper/connections'
import { DirectStatus, RTT_REQUEST_MS, transportOf } from './directStatus'
import { DeviceWays, openWays, reaches } from './deviceWays'
import { EngineGrantWays } from './grantWays'
import { readFront } from './helper/front'
import { WorkerLanFront } from './helper/frontWorker'
import { anyReachedPublicAddress, LanAccessMonitor, systemLookup, type HostLookup } from './lanAccess'
import {
  findNetHelper,
  helperEnv,
  helperProfileId,
  initEndpoint,
  insecureFileKey,
  insecureFileKeyProblems,
  launchHelper,
  packagedHelperCommit,
  type LaunchedHelper
} from './helper/process'
import {
  HELPER_TEXT,
  HelperHalted,
  HelperNotInBuild,
  HelperSupervisor,
  type HelperStatus
} from './helper/supervisor'
import { ManagedCloudflare } from './cloudflare/service'
import { EnginePlus, enginePlusOn } from './plus'
import { checkPlusAddress, plusUrlFromEnvironment } from './plusAddress'
import type { LoginStartQuestion } from './loginStart'
import { EnginePairing, fingerprintOf, shortDeviceId, type PairingStep } from './pairing'
import { EngineAccess } from './access'
import { dropOwnerRoles, grantRole } from './roles'
import { EngineEditor, engineEditorRefusal, type EngineEditorRights, type EngineEditorTestOptions } from './editor'
import { TunnelError } from '../net/editor/tunnel'
import {
  deviceRelay,
  dismissKey,
  relayTrust,
  type PeerRelayView,
  type RelayTrust,
  nextStale,
  offeredBy,
  readGrantRelays,
  readPeerRelays,
  readRelayInfo,
  readRelayList,
  relayError,
  relayLink,
  relaysStatus,
  type RelayView
} from './relays'
import { needsUpdate, readVersionRefusals, refusalMayChange, sameRefusals, type VersionRefusal } from './versionRefusals'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import { automatic, loopbackClass, ownerRoutes, readJoinHints } from './routes'
import { ACCOUNT_PHONE, DeviceRegistry, accountReservation, directionOf, isServingState, type EnginePeerRow } from './store'
import type { NetDatabase } from '../net/store/database'
import { readTicket } from './ticket'
import { SshAdd } from './ssh/add'
import { removeRequestsOf, type PrepareEngine } from './ssh/prepare'
import type { SshRequestStore } from './ssh/requests'

export const NON_KEEPER_MESSAGE =
  "This computer joined another computer's network, and its connection to it is off. Turn Networking off and on again to reconnect."

/** Turning networking on for Groups, on a profile whose network belongs to another computer: Bridge stays as it is. */
export const NEEDS_BRIDGE_MESSAGE =
  "This computer joined another computer's network. Turn Networking on in Settings first."

export const KEY_LOCKED_MESSAGE =
  "Can't open this computer's network key: the system keyring is locked or can't be reached. Networking starts once it opens."

/** The relay lists the app reads from its helper (Phase 3): own relays, pairings' relay info, callers' entries. */
type RelayList = 'relays' | 'peers' | 'grants'
const RELAY_LISTS: readonly RelayList[] = ['relays', 'peers', 'grants']

/** A lost key's replacement (`recovery.json`): the endpoint set aside, and when. */
interface KeyRecovery {
  state: 'replacing' | 'done'
  aside: string
  at: number
  /** Once done: whether the old endpoint had relays of its own and a Mousse Plus sign-in, which went with it. */
  relays?: boolean
  plus?: boolean
  /** Once done: the owner dismissed its notice. */
  dismissed?: boolean
}

/**
 * What the switch says after a failed start: the reason when the owner can act on it (another computer keeps this
 * profile's network, or networking needs a restart to come back), otherwise "Couldn't start".
 */
function startProblem(error: unknown): string {
  const reason = error instanceof NetError ? (error.details as { reason?: unknown } | undefined)?.reason : undefined
  return reason === 'not_keeper' || reason === 'restart_required' ? (error as Error).message : "Couldn't start"
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The public key an endpoint folder's `identity.json` records, if it can be read. */
function endpointKey(folder: string): string | undefined {
  try {
    const record = JSON.parse(readFileSync(join(folder, 'identity.json'), 'utf8')) as { public_key?: unknown }
    return typeof record?.public_key === 'string' && record.public_key ? record.public_key : undefined
  } catch {
    return undefined
  }
}

/** Whether an endpoint folder set aside had relays of its own (`relays.json`) and a Mousse Plus sign-in (`plus.json`). */
function lostWithEndpoint(folder: string): { relays: boolean; plus: boolean } {
  const read = (name: string): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  const relays = read('relays.json')?.relays
  const plus = read('plus.json')
  return {
    relays: Array.isArray(relays) && relays.length > 0,
    plus: typeof plus?.endpoint_id === 'string' && plus.endpoint_id !== ''
  }
}

interface EngineSettings {
  enabled: boolean
  profile: string
}

interface Started {
  rt: NetRuntime
  peers: DeviceRegistry
  sessions: EngineSessions
  timer: ReturnType<typeof setInterval>
  /** Aborted at a pairing's revocation: its handlers stop, nothing else does. */
  revocations: Map<NodeId, AbortController>
  pairing: EnginePairing
  /** The other direction of one-way pairings: requests, answers and what each side grants. */
  access: EngineAccess
  /** The engine's own editor tunnels and SSH endpoint (Phase 1b §9.2). */
  editor: EngineEditor
  /** What reads a right for the editor refusal, live. */
  rights: EngineEditorRights
  /** Listeners to let go of at stop. */
  release: Array<() => void>
  /** Set when `stop` begins: the store may close (the profile's Net shuts down alongside) before the helper has. */
  ending?: boolean
}

const policyView = (policy: NodePolicy): BridgeNodePolicy => ({
  blocked: policy.blocked,
  maxPermissionMode: policy.maxPermissionMode,
  terminal: policy.terminal,
  editor: policy.editor,
  bots: policy.bots,
  agentReach: policy.agentReach,
  work: policy.work
})

/**
 * The engine side of one profile's networking (Phase 1a): its pairings, their sessions and the policy for their
 * calls. It runs on the profile's net runtime (`net.db`, the dispatcher, the stream store) without v1's transports,
 * so remote threads and terminals work with v1 networking off.
 */
/** A pairing the other side ended: no device any more, whether or not what it left here is gone yet. */
const isEnded = (row: EnginePeerRow): boolean => !!row.ended && (row.state === 'ended' || row.state === 'removing')

/**
 * A device with no connection left to this computer (`serving` false; another still open keeps everything): its views
 * of the bots' and threads' browsers end, and a tab it took over goes back to its bot or agent at once, not when the
 * hold's lease runs out.
 */
export function releaseUnservedViews(node: NodeId, serving: boolean, bridge: Pick<BridgeProfileService, 'botViews' | 'threadViews'> | undefined): void {
  if (serving || !bridge) return
  bridge.botViews.releaseNode(node)
  bridge.threadViews.releaseNode(node)
}

export class NetEngineService implements EngineDirectoryPort {
  private started?: Started
  /** The window of this profile's own delegation, as its last renewal saw it. */
  private own?: { issuedAt: number; expiresAt: number }
  /** The helper this profile's connections run through, while one runs. */
  private helper?: EngineHelper
  /** Runs the helper process, once `startHelper` asked for it. */
  private supervisor?: HelperSupervisor
  private activeFront?: WorkerLanFront
  /** The bundled LAN worker for a service run directly from source by the network tests. */
  frontWorkerScript?: string
  /** Why this profile's networking could not start, or turned itself off, until it starts again. */
  private problem?: string
  /** The engine commit an installed app's helper must be built from, read at its launch. */
  private packagedCommit?: string
  /**
   * Starts a helper with the environment it would get (`helperEnvironment`); tests put a fake one here. By default,
   * the binary of this build (design §1).
   */
  launcher?: (env: NodeJS.ProcessEnv) => Promise<LaunchedHelper>
  /** Tests stop this computer at a pairing step, as a crash would (until the engine starts again). */
  pairingCrash?: (step: PairingStep) => boolean
  /** Tests give the engine's editor tunnels an echo far end, a folder of host keys or an endpoint host of their own. */
  editorTest?: EngineEditorTestOptions
  /** The pairings the editor aliases were last told of. */
  private aliasedComputers?: string

  /**
   * Opens a loopback tunnel to `target` on `node`, once the computer's status lets a call through (as an editor
   * connection waits). Rejects with a `TunnelError`; never opens anything on this computer.
   */
  async openLoopback(node: NodeId, target: LoopbackTarget, signal?: AbortSignal): Promise<LoopbackClientTunnel> {
    const started = this.started
    if (!started) throw new TunnelError('offline')
    await reachForEditor(this.gate(), node, signal)
    if (this.started !== started || !started.peers.serving(node)) throw new TunnelError('offline')
    let client: ReturnType<typeof started.sessions.client>
    try {
      client = started.sessions.client(node)
    } catch {
      throw new TunnelError('offline')
    }
    return started.editor.loopback.open(started.editor.clientLink(node, client), target, signal)
  }

  /** The pairings an editor can open a folder on: every serving one, by its name. */
  private editorComputers(): Array<{ node: NodeId; name: string }> {
    return (this.started?.peers.all() ?? [])
      .filter((row) => !row.deviceKind && isServingState(row.state))
      .map((row) => ({ node: row.localId, name: row.name }))
  }
  private starting?: Promise<void>
  /** When each condition a device's row reports began (`<node> finishing|in|out`), while it holds. */
  private readonly since = new Map<string, number>()
  readonly cloudflare: ManagedCloudflare
  /** Wakes the windows when a condition is due to show (`rowStuckMs` after it began). */
  private stuckTimer?: ReturnType<typeof setTimeout>
  /** Mousse Plus and "Remove on all my hosts", as the helper reports them (Phase 4). */
  // A change to the account (which phones are on it) may allow a relay without asking.
  readonly plus = new EnginePlus(
    () => {
      this.autoAllowRelays()
      this.changed()
    }
  )
  /** The helper `keepShownReach` is through with: what this computer listens on may be changed by itself from then on. */
  private reachKept?: EngineHelper
  /**
   * What the helper running now said of relays (Phase 3): undefined until it answered, null when it has none (it
   * refused `relay.list`).
   */
  private relayView?: RelayView | null
  /** Which ways each device that uses this computer may reach it over (its grant's ways). */
  private readonly grantWays: EngineGrantWays = new EngineGrantWays({
    helper: () => this.helper,
    changed: () => this.changed(),
    listed: () => this.deviceWays.enforce()
  })
  private readonly deviceWays: DeviceWays = new DeviceWays({
    peers: () => this.started?.peers,
    helper: () => this.helper,
    grants: this.grantWays,
    relays: () => this.relayView,
    live: (node) => {
      const way = deviceRoute(this.started?.sessions.inUse(node)?.route)
      return way === 'quic' ? 'relay' : way
    },
    ready: async () =>
      // A helper that can't say is taken as reachable by every way: the last one is then never found by mistake.
      this.waysAvailable().then(
        (ways) => new Set(ways.filter(({ state }) => state === 'ready').map(({ way }) => way)),
        () => new Set(GRANT_WAYS)
      ),
    setAddresses: (row, addresses) => this.setAddresses(row, addresses),
    dial: (row) => {
      if (directionOf(row) !== 'in' && !this.started?.sessions.online(row.localId))
        void this.helper?.dial(row.endpoint, row.localId).catch(() => undefined)
    },
    changed: () => this.changed()
  })
  /** Why relayed hosts stay relayed, and round trips (`path.direct`, `conn.rtt`). */
  private readonly direct = new DirectStatus({
    measure: async (conn) => {
      const helper = this.helper
      if (!helper?.ready()) return undefined
      const reply = await helper.request('conn.rtt', { conn }, RTT_REQUEST_MS)
      return typeof reply.ms === 'number' && Number.isFinite(reply.ms) ? reply.ms : undefined
    },
    changed: () => this.changed()
  })
  /** Structured macOS Local Network privacy denial state, owned here and pushed to windows via `status()`. */
  readonly lanAccess = new LanAccessMonitor({
    offLanReachable: () => this.hasOffLanReachability(),
    changed: () => this.changed()
  })
  /**
   * The relay lists to read again (`relays`, `peers`, `grants`), gathered over `relayReadDebounceMs` so a burst of
   * events reads each list once. `relayReading` is the read running; what arrives meanwhile waits for the next.
   */
  private readonly relayWanted = new Set<RelayList>()
  private relayTimer?: ReturnType<typeof setTimeout>
  private relayReading?: Promise<void>
  /** The relay destinations the owner said Not now to, or stopped using: not asked about again (`dismissKey`). */
  private relayDismissed?: Set<string>
  /** `relay-dismissed.json` is there but can't be read: no relay is allowed without asking until it is written again. */
  private dismissedUnreadable = false
  /**
   * Relay routes (`dismissKey`) allowed without asking (`relayTrust`) since the helper said hello: `pending` while the
   * allow runs, then `done` or `failed`. Each is tried once; one still waiting after that is asked about.
   */
  private readonly autoAllowed = new Map<string, 'pending' | 'done' | 'failed'>()
  /**
   * Each device's last refusal for version (pair-with-IP design §5), by identity, as the helper running now lists
   * them; undefined until read, and always for a helper without `version-refusals`. Read again after the events that
   * may change one (`refusalMayChange`), gathered over `relayReadDebounceMs`, one read at a time.
   */
  private refusals?: Map<string, VersionRefusal>
  private refusalTimer?: ReturnType<typeof setTimeout>
  private refusalReading?: Promise<void>
  private refusalAgain = false
  private refusalTicker?: ReturnType<typeof setInterval>
  /** When the refusals were last read (ms since 1970); 0 before the first read. */
  private refusalReadAt = 0
  /**
   * The devices (identities) whose one "needs a Mousse update" notice a window was given, by the refusal's `since`;
   * one leaves once its refusal clears or another takes its place.
   */
  private versionTold?: Map<string, number>
  /**
   * One status per paired computer (`docs/plans/online-status.md`): its only owner. `online` and `connecting` read
   * it, and every change is pushed (`onStatus`).
   */
  readonly statuses = new ComputerStatusBook()
  constructor(
    private readonly options: {
      profileDir: string
      installationHome?: string
      profileId: string
      net: NetService
      /** This computer's key and id, which prove it in each hello (`computerProof.ts`). Absent: plain hellos only. */
      computer?: ComputerIdentity
      bridge(): BridgeProfileService | undefined
      botDeviceAccess?: Pick<import('../bots/definitions/BotDeviceAccessStore').BotDeviceAccessStore,
        'forgetDevice' | 'migrateDeviceKeys' | 'onChange'>
      /** The name this computer gives itself in `hello` and when it bootstraps an identity. */
      name?: () => string
      /** The name given a pairing on this computer only (Settings → Devices), shown in its row instead of its own. */
      nickname?: (node: NodeId) => string | undefined
      /** Something a window shows changed: the switch, the helper, a device's row or whether it is online. */
      onChanged?: () => void
      /** A computer's status changed (undefined: its pairing went away). */
      onStatus?: (node: NodeId, status: ComputerStatus | undefined) => void
      /** The installation's start-at-login question (§10), asked when the switch is turned on in a window. */
      loginStart?: LoginStartQuestion
    }
  ) {
    this.plus.onLinkChange((_, linked) => {
      if (linked) void this.openToNetwork().catch(() => undefined)
    })
    this.statuses.onChange((node, status, before) => {
      this.callBackWhenIn(node, status, before)
      this.tellBridge(node, status, before)
      options.onStatus?.(node, status)
    })
    this.cloudflare = new ManagedCloudflare(
      join(this.directory, 'cloudflare'),
      join(options.installationHome ?? options.profileDir, 'runtimes', 'cloudflared'),
      () => this.changed()
    )
    options.net.onSetAside((suffix) => this.setAside(suffix))
  }

  /** This profile's folder. */
  get profileDir(): string {
    return this.options.profileDir
  }
  private get directory(): string {
    return join(this.options.profileDir, 'net-engine')
  }
  private get settingsPath(): string {
    return join(this.directory, 'settings.json')
  }
  /** The Plus address set in Labs → Advanced for this profile (`{ "address": "https://…" }`). */
  private get plusAddressPath(): string {
    return join(this.directory, 'plus-address.json')
  }
  /** The helper's state folder: its endpoint (key reference, grants, peers, log). */
  private get endpointPath(): string {
    return join(this.directory, 'endpoint')
  }
  private selfName(): string {
    return this.displayName ?? this.options.name?.() ?? hostname()
  }
  /** The name this computer gives itself to its pairings, when set (tests name their computers). */
  displayName?: string
  /** The name this computer gives itself (what a joiner's question shows). */
  ownName(): string {
    return this.selfName()
  }
  /** The name the helper last heard, in its `hello` or a `config.set`. */
  private toldName?: string
  /**
   * Tells the helper this computer's name when it changed since the helper heard it: the OS's computer name can
   * answer after the helper started, and a join or an approval sends the helper's name to the other computer.
   */
  async tellName(): Promise<void> {
    const helper = this.helper,
      name = this.selfName()
    if (!helper || name === this.toldName) return
    try {
      await helper.request('config.set', { name })
      if (this.helper === helper) this.toldName = name
    } catch {
      // The name it heard last stands.
    }
  }

  /** Every pairing row, tombstones too (read-only; for diagnostics and tests). */
  peerRows(): EnginePeerRow[] {
    return this.started?.peers.all() ?? []
  }

  /**
   * The helper identity of the computer this one pairs with as `node`: what every computer knows it by, where `node` is
   * this computer's own name for it. Undefined for a node that is no serving pairing here.
   */
  endpointOf(node: NodeId): string | undefined {
    return this.started?.peers.serving(node)?.endpoint
  }

  /**
   * The computer that goes by the helper identity `endpoint`, as this one names it: `self` for this computer, the node
   * of a serving pairing, else undefined.
   */
  nodeOfEndpoint(endpoint: string): NodeId | 'self' | undefined {
    if (!endpoint) return undefined
    if (typeof this.helper?.info.identity === 'string' && this.helper.info.identity === endpoint) return 'self'
    return this.started?.peers.byEndpoint(endpoint)?.localId
  }

  settings(): EngineSettings | undefined {
    try {
      const value = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<EngineSettings>
      return value && typeof value.enabled === 'boolean' && typeof value.profile === 'string'
        ? { enabled: value.enabled, profile: value.profile }
        : undefined
    } catch {
      return undefined
    }
  }

  /** The Plus address saved in Labs for this profile, or undefined when none is. */
  plusSetting(): string | undefined {
    try {
      const value = JSON.parse(readFileSync(this.plusAddressPath, 'utf8')) as { address?: unknown }
      return typeof value?.address === 'string' && value.address ? value.address : undefined
    } catch {
      return undefined
    }
  }

  /**
   * What Labs shows: the saved address, and `MOUSSE_NET_PLUS_URL` when the service's environment sets it (it wins),
   * as the origin the helper gets when it is one.
   */
  plusAddress(): NetEnginePlusAddress {
    const setting = this.plusSetting(),
      raw = plusUrlFromEnvironment(),
      environment = raw && (checkPlusAddress(raw) ?? raw)
    return { ...(setting ? { setting } : {}), ...(environment ? { environment } : {}) }
  }

  /** Plus settings save one at a time: each restart waits for the one before it. */
  private plusSettingsSaves: Promise<unknown> = Promise.resolve()

  /**
   * Labs → Advanced → Mousse Plus address: saves `text` for this profile (empty clears it) and restarts the helper,
   * which reads the address only at start, the way a Reach change that needs new listeners does. Only `https://`
   * is taken here: a local http stand-in goes through the environment. An address the helper would refuse is
   * refused here and nothing changes; so is any change while the environment sets one.
   */
  setPlusAddress(text: string): Promise<void> {
    const save = this.plusSettingsSaves.then(() => this.savePlusAddress(text))
    this.plusSettingsSaves = save.catch(() => undefined)
    return save
  }

  private async savePlusAddress(text: string): Promise<void> {
    if (plusUrlFromEnvironment())
      throw new NetError('bad_request', 'MOUSSE_NET_PLUS_URL sets the Mousse ID address on this computer.', {
        details: { reason: 'plus_address_from_environment' }
      })
    const typed = text.trim()
    const address = typed ? checkPlusAddress(typed, { localHttp: false }) : undefined
    if (typed && !address)
      throw new NetError('bad_request', 'Use an https:// address like https://plus.example.com, with no path.', {
        details: { reason: 'bad_plus_address' }
      })
    if (address === this.plusSetting()) return
    if (address) {
      atomicWriteJsonSync(this.plusAddressPath, { address })
    } else {
      rmSync(this.plusAddressPath, { force: true })
    }
    this.changed()
    await this.restartHelper()
  }

  private get automaticComputersPath(): string {
    return join(this.directory, 'automatic-computers.json')
  }

  // An unreadable choice must never be taken as permission to reconnect.
  private automaticComputers(): boolean {
    if (!this.options.computer) return false
    try {
      return JSON.parse(readFileSync(this.automaticComputersPath, 'utf8'))?.on === true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  setAutomaticComputers(on: boolean): Promise<void> {
    const save = this.plusSettingsSaves.then(async () => {
      if (on === this.automaticComputers()) return
      atomicWriteJsonSync(this.automaticComputersPath, { on })
      // Fence existing sessions synchronously. A pending list also rechecks the setting at projection.
      const started = this.started
      // Turned on again: every computer of the account is asked for, those removed earlier too.
      if (on) started?.peers.clearKeptOut()
      if (!on && started) {
        for (const row of started.peers.all()) {
          if (!isServingState(row.state)) continue
          if (row.accountGrant && row.accountGrant !== ACCOUNT_PHONE) started.pairing.accountLeft(row)
          if (!row.computerBinding) continue
          this.teardown(row.localId)
          started.peers.prune(row.localId, true)
        }
      }
      this.changed()
      await this.restartHelper()
    })
    this.plusSettingsSaves = save.catch(() => undefined)
    return save
  }

  /** The environment this profile's helper starts with: the service's, with its Plus address (`helperEnv`). */
  helperEnvironment(): NodeJS.ProcessEnv {
    const env = helperEnv(process.env, this.plusSetting())
    env.MOUSSE_NET_ACCOUNT_COMPUTERS = this.automaticComputers() ? '1' : '0'
    return env
  }

  /** Whether the engine is on and serving for this profile now. */
  on(): boolean {
    return !!this.started
  }
  /** The switch is off, or the engine has started (its pairings are known). */
  settled(): boolean {
    return !!this.started || !this.settings()?.enabled
  }

  /**
   * Turns the switch on and starts the engine (its helper starts with `startHelper`; tests link sessions directly).
   * `leaveBridge`: turned on for something that needs only the engine (creating a Group), so the old Bridge is never
   * turned back on. A profile whose engine needs Bridge is refused before the switch moves.
   */
  async enable(options: { leaveBridge?: boolean } = {}): Promise<void> {
    if (options.leaveBridge) await this.refuseWithoutBridge()
    await this.turnOn(options.leaveBridge === true)
  }

  /** The switch moves on, and the engine starts (`enable`, after its check). */
  private async turnOn(leaveBridge: boolean): Promise<void> {
    const { net } = this.options
    this.writeSettings(true)
    this.changed()
    // Settings has one Networking switch, whose off turns v1 off too: on a profile that joined another computer's
    // network its on turns v1 back on, which the engine needs there. Only the owner's switch does this, never a
    // start on its own (a `net disable` stays), and before the engine's start, which a start-over waits on.
    if (!leaveBridge && typeof net.resumeForEngine === 'function') await net.resumeForEngine()
    await this.start()
  }

  /**
   * Turning networking on for something that needs only the engine, on a profile whose engine starts only with the old
   * Bridge on: refused, and Bridge stays as it is. With the switch already on (Bridge was turned off since), Settings'
   * switch turned off and on again reconnects; otherwise turning it on in Settings does.
   */
  private async refuseWithoutBridge(): Promise<void> {
    const { net } = this.options
    if (typeof net.engineNeedsBridge !== 'function' || !(await net.engineNeedsBridge())) return
    const message = this.settings()?.enabled ? NON_KEEPER_MESSAGE : NEEDS_BRIDGE_MESSAGE
    throw new NetError('forbidden', message, { details: { reason: 'needs_bridge' } })
  }

  /**
   * The switch in Settings: on, and the helper runs. The start-at-login question is settled beside the helper's
   * start (it reads the startup entry), so the reply carries it.
   */
  async switchOn(options: { leaveBridge?: boolean } = {}): Promise<void> {
    // Before the switch moves: whatever stops it here (the refusal, or the check itself failing) goes back to the
    // caller and leaves the switch, its problem text and its retries as they were.
    if (options.leaveBridge) await this.refuseWithoutBridge()
    try {
      await this.turnOn(options.leaveBridge === true)
    } catch (error) {
      // What the switch shows; a locked key is tried again, as when the daemon starts networking.
      this.startFailed(error)
      throw error
    }
    const question = this.options.loginStart?.turnedOn().catch(() => false)
    try {
      await this.startHelper()
    } finally {
      await question
    }
  }

  /** The window's answer to the start-at-login question: `start` installs the existing startup entry. */
  async answerLoginStart(start: boolean): Promise<void> {
    await this.options.loginStart?.answer(start)
    this.changed()
  }

  /** Turns the switch off: the helper gets `shutdown` and the engine stops. Pairings stay for the next time. */
  async disable(): Promise<void> {
    this.writeSettings(false)
    this.problem = undefined
    // Turned off by the person: editor tunnels end, and what the endpoint started for any device stops.
    this.started?.editor.tunnels.endAll('net_off')
    this.started?.editor.loopback.endAll('net_off')
    await this.stop()
    this.changed()
  }

  /** What Settings → Devices and the picker read: the switch, the helper and each paired computer. */
  status(): NetEngineStatus {
    // Opening Devices shows the refusals as the helper holds them now, not only as its last event left them.
    this.freshRefusals()
    // This computer's name changed since the account heard it (the OS name answers late, a profile was renamed).
    if (this.helper) void this.plus.account.tellLabel()
    const helper = this.helperStatus()
    const text = 'text' in helper ? helper.text : undefined
    const cloudflare = this.cloudflare.status()
    const mousseRelayInUse = this.mousseRelayInUse()
    return {
      enabled: !!this.settings()?.enabled,
      on: this.on(),
      helper: {
        state: helper.state,
        ...(text ? { text } : {}),
        ...('step' in helper && helper.step ? { step: helper.step } : {})
      },
      ...(this.helper?.paused ? { paused: this.helper.paused } : {}),
      ...(typeof this.helper?.info.identity === 'string'
        ? {
            identity: this.helper.info.identity,
            // What Add a device shows as "This computer", for a person to compare on the other screen.
            me: { name: this.ownName(), device: shortDeviceId(this.helper.info.identity) }
          }
        : {}),
      devices: this.devices(),
      ...(this.endedPairings().length ? { ended: this.endedPairings() } : {}),
      ...(this.helper?.has('account-computers') ? { automaticComputers: this.automaticComputers() } : {}),
      ...(this.computerConflicts().length ? { computerConflicts: this.computerConflicts() } : {}),
      ...this.resetLoses(),
      approvals: [...(this.started?.pairing.pendingApprovals().map((approval) => this.withAccess(approval)) ?? []), ...(this.helper ? this.plus.account.approvals() : [])],
      ...(this.started?.access.pending().length ? { accessAsks: this.started.access.pending() } : {}),
      ...(this.routes().length ? { routes: this.routes() } : {}),
      ...(this.sharedAccount() ? { sharedAccount: true } : {}),
      ...(this.settings()?.enabled && this.options.loginStart?.asking() ? { loginStart: 'ask' as const } : {}),
      scanIntervalMs: engineLimits().scanIntervalMs,
      ...(this.helper?.features().length ? { features: this.helper.features() } : {}),
      ...(this.started?.pairing.links().length ? { links: this.started.pairing.links() } : {}),
      ...(this.started?.pairing.joins().length ? { joins: this.started.pairing.joins() } : {}),
      ...(this.started?.pairing.directs().length ? { directs: this.started.pairing.directs() } : {}),
      ...(this.started?.pairing.invites().length ? { invites: this.started.pairing.invites() } : {}),
      ...(this.started?.pairing.endedInvites().length ? { endedInvites: this.started.pairing.endedInvites() } : {}),
      ...(this.started?.pairing.directJoins().length ? { directJoins: this.started.pairing.directJoins() } : {}),
      ...(this.reach() ? { reach: this.reach() } : {}),
      ...(cloudflare ? { cloudflare } : {}),
      ...(this.relayView ? { relays: relaysStatus(this.relayView) } : {}),
      ...(this.keyNotice() ? { keyReplaced: this.keyNotice() } : {}),
      ...(this.lanAccess.state().state === 'blocked' ? { lanAccess: this.lanAccess.state() } : {}),
      workOnThreads: this.options.net.nodePolicyConfig().workOnThreads !== false,
      ...(this.helper ? this.plus.view((identity) => this.peerName(identity), mousseRelayInUse) : {}),
      plusAddress: this.plusAddress(),
      ...(enginePlusOn() ? {} : { plusOff: true as const })
    }
  }

  /**
   * Turning off "Work on threads" ends open editor tunnels and private streams with `setting_off`.
   */
  setWorkOnThreads(enabled: boolean): void {
    this.options.net.setWorkOnThreads(enabled)
    this.changed()
  }

  // ---------------------------------------------------------------- relays (Phase 3 §B.5, §B.9, §B.11)

  /**
   * Settings → Reach → Your own relay: the owner pastes the link `mousse-relay init` or `enroll` printed. The helper
   * dials the relay pinned to the link's id and registers; pasting is also the owner's approval of that relay.
   */
  async enrollRelay(link: string): Promise<void> {
    const helper = this.relayHelper()
    const value = relayLink(link)
    if (!value)
      throw new NetError('bad_request', "That isn't a relay link.", { details: { reason: 'bad_link' } })
    let answer: Record<string, unknown>
    try {
      answer = await helper.request(
        'relay.enroll',
        { link: value },
        engineLimits().relayEnrollDeadlineMs
      )
    } catch (error) {
      throw relayError(error)
    }
    this.relayInfo(helper, answer.relay)
    this.rereadRelays()
  }

  /** Remove on one of this computer's relays: it stops registering there, and leaves the next invitations. */
  async removeRelay(relay: string): Promise<void> {
    const helper = this.relayHelper()
    try {
      await helper.request('relay.remove', { relay })
    } catch (error) {
      throw relayError(error)
    }
    if (this.helper === helper) this.relayView?.relays.delete(relay)
    this.changed()
    this.rereadRelays()
  }

  /** New relay key: a new registration key takes over, the old one kept until the overlap ends (§B.4, §B.11). */
  /** New relay key, or with `cancel` its Cancel while the relay has not taken the new key. */
  async rotateRelay(relay: string, cancel = false): Promise<void> {
    const helper = this.relayHelper()
    let answer: Record<string, unknown>
    try {
      answer = await helper.request('relay.rotate', cancel ? { relay, cancel: true } : { relay })
    } catch (error) {
      throw relayError(error)
    }
    this.relayInfo(helper, answer.relay)
  }

  /**
   * Allow on "<host> can also be reached through a relay you haven't used before… Allow?" (§B.11), the same without
   * asking for a relay the trust rule allows (`autoAllowRelays`), or Stop using on its row: the
   * pairing's relay route to `destination` is dialled from now on, or no longer. Only a destination that pairing's
   * relay info offers here is taken. Stopping is also Not now: the row does not ask about it again.
   */
  async allowRelay(node: NodeId, destination: string, allow: boolean): Promise<void> {
    const { row, parsed } = this.relayRoute(node, destination)
    if (allow) this.deviceWays.refuseOff(row, parsed.destination)
    const helper = this.relayHelper()
    try {
      await helper.request(allow ? 'peer.relay.allow' : 'peer.relay.disallow', {
        identity: row.endpoint,
        destination: parsed.destination
      })
    } catch (error) {
      throw relayError(error)
    }
    this.setDismissed(row.endpoint, parsed.destination, !allow)
    // The row changes at once; the read after it confirms.
    const peer = this.relayView?.peers.get(row.endpoint.toLowerCase())
    const route = peer?.routes.find((item) => item.destination === parsed.destination)
    if (route) {
      route.approved = allow
      if (allow) route.source = 'manifest'
      else delete route.source
    }
    this.changed()
    this.rereadRelays('peers')
  }

  /** Not now on a relay route's Allow? row: it is not asked about again, and it is not dialled. */
  dismissRelay(node: NodeId, destination: string): void {
    const { row, parsed } = this.relayRoute(node, destination)
    this.setDismissed(row.endpoint, parsed.destination, true)
    this.changed()
  }

  /** A pairing and one relay destination its relay info offers here; anything else is refused. */
  private relayRoute(node: NodeId, destination: string): { row: EnginePeerRow; parsed: { destination: string } } {
    const started = this.require()
    const row = started.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    this.refuseCutOff(node)
    // A Mousse relay is named by its opaque key, which the helper takes back as it is.
    const shown = relayDestination(destination)
    if (!shown)
      throw new NetError('bad_request', "That isn't a relay.", { details: { reason: 'bad_destination' } })
    const parsed = { destination: shown }
    if (!offeredBy(this.relayView ?? undefined, row.endpoint, parsed.destination))
      throw new NetError('bad_request', `${row.name} doesn't offer that relay.`, {
        details: { reason: 'not_offered' }
      })
    return { row, parsed }
  }

  /** `relay-dismissed.json` in this profile's engine folder: the destinations not to ask about again. */
  private get dismissedPath(): string {
    return join(this.directory, 'relay-dismissed.json')
  }

  private dismissed(): Set<string> {
    if (this.relayDismissed) return this.relayDismissed
    let keys: string[] = []
    try {
      const value = JSON.parse(readFileSync(this.dismissedPath, 'utf8')) as { dismissed?: unknown }
      if (Array.isArray(value?.dismissed))
        keys = value.dismissed.filter((key): key is string => typeof key === 'string')
      else throw new Error('not a list')
    } catch {
      // None yet; one that is there but can't be read may hold a Not now: nothing is allowed without asking then.
      if (existsSync(this.dismissedPath)) this.dismissedUnreadable = true
    }
    this.relayDismissed = new Set(keys)
    return this.relayDismissed
  }

  /**
   * Records the owner's Not now or Stop using (`dismissed`), or takes it back. A Not now that can't be saved fails:
   * after a restart it would be gone, and the relay could be allowed without asking. It still holds for this run.
   */
  private setDismissed(identity: string, destination: string, dismissed: boolean): void {
    const keys = this.dismissed()
    const key = dismissKey(identity, destination)
    if (keys.has(key) === dismissed) return
    if (dismissed) keys.add(key)
    else keys.delete(key)
    try {
      mkdirSync(this.directory, { recursive: true })
      atomicWriteJsonSync(this.dismissedPath, { dismissed: [...keys] })
      this.dismissedUnreadable = false
    } catch {
      if (dismissed)
        throw new NetError('internal', "Done, but this computer couldn't save it. It may ask again after a restart.", {
          details: { reason: 'store_failed' }
        })
    }
  }

  // ---------------------------------------------------------------- a lost network key

  /**
   * `recovery.json` in this profile's engine folder, outside `endpoint/`: a lost key's replacement, `replacing` from
   * the set-aside until the new endpoint's hello, then `done`. It is what allows one replacement per lost key, across
   * the switch and app restarts.
   */
  private get recoveryPath(): string {
    return join(this.directory, 'recovery.json')
  }

  /** The replacement on record; one that can't be read counts as running, so it never allows a second one. */
  private recovery(): KeyRecovery | undefined {
    if (!existsSync(this.recoveryPath)) return undefined
    try {
      const value = JSON.parse(readFileSync(this.recoveryPath, 'utf8')) as Partial<KeyRecovery>
      if (
        (value?.state === 'replacing' || value?.state === 'done') &&
        typeof value.aside === 'string' &&
        typeof value.at === 'number'
      )
        return {
          state: value.state,
          aside: value.aside,
          at: value.at,
          ...(value.relays === true ? { relays: true } : {}),
          ...(value.plus === true ? { plus: true } : {}),
          ...(value.dismissed === true ? { dismissed: true } : {})
        }
    } catch {
      // Unreadable: as below.
    }
    return { state: 'replacing', aside: '', at: 0 }
  }

  /**
   * Whether the endpoint in place is the replacement `recovery` records: the old one is set aside, and the one here
   * has another key (an old record that can't be read counts as another). Only then are the old key's pairings
   * retired and the replacement told; a record whose set-aside never happened, or one that can't be read, only
   * stops a second replacement.
   */
  private replacedNow(recovery: KeyRecovery | undefined): recovery is KeyRecovery {
    if (recovery?.state !== 'replacing' || !recovery.aside || !existsSync(recovery.aside)) return false
    const now = endpointKey(this.endpointPath)
    return !!now && now !== endpointKey(recovery.aside)
  }

  /**
   * The helper exited saying this computer's key is gone for good (`identity_lost`). Once per lost key: the endpoint
   * goes aside as `endpoint.lost-<time>` (kept), `recovery.json` says a replacement runs, and the next start makes a
   * new endpoint with the old one's listener settings; the pairings made with the old key are retired once it is in
   * place. A replacement that is lost too before its hello stops the restarts instead.
   */
  private identityLost(): 'again' | 'backoff' | 'stop' {
    return this.setKeyAside('lost').outcome
  }

  /**
   * The key replacement's first step, for a lost key or for the computer reset (`reset`): `recovery.json` says a
   * replacement runs, and the endpoint goes aside as `endpoint.<why>-<time>`, kept. The next helper start makes a new
   * endpoint (a new key) with its listener settings, and the pairings made with the old key are retired then.
   */
  private setKeyAside(why: 'lost' | 'reset'): { outcome: 'again' | 'backoff' | 'stop'; path: string } {
    const earlier = this.recovery()
    const at = Date.now()
    const aside = `${this.endpointPath}.${why}-${at}`
    // The set-aside happened, and the new key went before it ever said hello: no second replacement.
    if (earlier?.state === 'replacing' && (!earlier.aside || existsSync(earlier.aside))) return { outcome: 'stop', path: aside }
    // Recorded before the rename: a stop between them finds the record and an endpoint still in place, and goes on.
    try {
      mkdirSync(this.directory, { recursive: true })
      atomicWriteJsonSync(this.recoveryPath, { state: 'replacing', aside, at } satisfies KeyRecovery)
    } catch (error) {
      console.warn(`could not record the network key's replacement: ${errorText(error)}`)
      return { outcome: 'backoff', path: aside }
    }
    try {
      if (existsSync(this.endpointPath)) renameSync(this.endpointPath, aside)
    } catch (error) {
      console.warn(`could not set the endpoint aside: ${errorText(error)}`)
      try {
        if (earlier) atomicWriteJsonSync(this.recoveryPath, earlier)
        else rmSync(this.recoveryPath, { force: true })
      } catch {
        // The record says replacing with an aside that does not exist: the next loss tries again.
      }
      return { outcome: 'backoff', path: aside }
    }
    this.changed()
    return { outcome: 'again', path: aside }
  }

  /**
   * The pairings made with the old key become `key_replaced` (kept, shown as "Pair again"), removals of the old key
   * finish here, and this profile's Add over SSH requests end, so a new request gets a new grant. Runs before the new
   * helper's hello, whose recovery would otherwise dial and resume them.
   */
  private retireOldKey(at: number): void {
    const started = this.started
    if (!started) return
    const retired = started.peers.retireForNewKey(at)
    for (const node of retired) this.teardown(node)
    const host = this.sshHost
    if (host) host.requests.retireProfile(host.selector())
    if (retired.length) this.changed()
  }

  /**
   * The new endpoint said hello: the replacement is done, and its notice shows until dismissed. It names the relays
   * and the Mousse Plus sign-in the old endpoint had, as they stayed with it.
   */
  private keyReplaced(recovery: KeyRecovery): void {
    const lost = lostWithEndpoint(recovery.aside)
    try {
      atomicWriteJsonSync(this.recoveryPath, {
        state: 'done',
        aside: recovery.aside,
        at: recovery.at,
        ...(lost.relays ? { relays: true } : {}),
        ...(lost.plus ? { plus: true } : {})
      } satisfies KeyRecovery)
    } catch (error) {
      console.warn(`could not record the new network key: ${errorText(error)}`)
    }
    this.changed()
  }

  /** The "new network key" notice, while it is not dismissed. */
  private keyNotice(): NetEngineStatus['keyReplaced'] {
    const recovery = this.recovery()
    if (recovery?.state !== 'done' || recovery.dismissed) return undefined
    return {
      at: recovery.at,
      ...(recovery.relays ? { relays: true } : {}),
      ...(recovery.plus ? { plus: true } : {})
    }
  }

  /** Dismiss on the "new network key" notice: it does not show again. */
  dismissKeyNotice(): void {
    const recovery = this.recovery()
    if (recovery?.state !== 'done' || recovery.dismissed) return
    try {
      atomicWriteJsonSync(this.recoveryPath, { ...recovery, dismissed: true } satisfies KeyRecovery)
    } catch {
      // It shows again; dismissing again tries again.
    }
    this.changed()
  }

  // ---------------------------------------------------------------- version refusals (pair-with-IP design §5)

  /** `version-notices.json` in this profile's engine folder: the devices whose "needs a Mousse update" notice showed. */
  private get versionToldPath(): string {
    return join(this.directory, 'version-notices.json')
  }

  /** Each device's refusal (by identity) whose notice a window was given to show, by the refusal's `since`. */
  private told(): Map<string, number> {
    if (this.versionTold) return this.versionTold
    const told = new Map<string, number>()
    try {
      const value = JSON.parse(readFileSync(this.versionToldPath, 'utf8')) as { told?: unknown }
      if (value?.told && typeof value.told === 'object' && !Array.isArray(value.told))
        for (const [identity, since] of Object.entries(value.told as Record<string, unknown>))
          if (typeof since === 'number' && Number.isFinite(since)) told.set(identity, since)
    } catch {
      // None yet.
    }
    this.versionTold = told
    return told
  }

  private saveTold(): void {
    try {
      atomicWriteJsonSync(this.versionToldPath, { told: Object.fromEntries(this.told()) })
    } catch {
      // Kept for this run.
    }
  }

  /**
   * A window asks to show the "needs a Mousse update" notice of `node`'s refusal recorded at `since`: only the first
   * ask for the refusal that holds now is granted, so one window shows it, once, until that refusal clears. An ask for
   * an older or later refusal is refused.
   */
  claimVersionNotice(node: NodeId, since: number): { show: boolean } {
    const row = this.require().peers.get(node)
    if (!row || row.state === 'removed') throw new NetError('bad_request', 'Unknown device.')
    const identity = row.endpoint.toLowerCase()
    const told = this.told()
    if (this.refusals?.get(identity)?.since !== since || told.get(identity) === since) return { show: false }
    told.set(identity, since)
    this.saveTold()
    this.changed()
    return { show: true }
  }

  /** Forgets the last helper's refusals (a helper stopped, or another took over). */
  private dropRefusals(): void {
    this.refusals = undefined
    if (this.refusalTimer) clearTimeout(this.refusalTimer)
    this.refusalTimer = undefined
    if (this.refusalTicker) clearInterval(this.refusalTicker)
    this.refusalTicker = undefined
    this.refusalAgain = false
    this.refusalReadAt = 0
  }

  /** Reads the refusals every `refusalReadMs` while the helper runs. */
  private tickRefusals(helper: EngineHelper): void {
    if (this.helper !== helper || !helper.ready()) return
    this.refusalTicker = setInterval(() => this.rereadRefusals(), engineLimits().refusalReadMs)
    this.refusalTicker.unref?.()
  }

  /** Reads the refusals again while the helper runs; requests meanwhile share one read. */
  private rereadRefusals(): void {
    if (!this.helper?.ready()) return
    if (this.refusalReading) {
      this.refusalAgain = true
      return
    }
    if (this.refusalTimer) return
    this.refusalTimer = setTimeout(() => {
      this.refusalTimer = undefined
      const helper = this.helper
      if (!helper) return
      this.refusalReading = this.readRefusals(helper)
        .catch(() => undefined)
        .finally(() => {
          this.refusalReading = undefined
          if (!this.refusalAgain) return
          this.refusalAgain = false
          this.rereadRefusals()
        })
    }, engineLimits().relayReadDebounceMs)
    this.refusalTimer.unref?.()
  }

  /**
   * Both lists carry the refusals: `peers.list` the devices this computer uses, `grants.list` those that use it.
   * Windows and the bridge hear only of a change: a pairing cut off goes offline for the bridge (its threads hidden,
   * kept), and one that agreed a version since comes back.
   */
  private async readRefusals(helper: EngineHelper): Promise<void> {
    const [peers, grants] = await Promise.all([helper.request('peers.list'), helper.request('grants.list')])
    if (this.helper !== helper) return
    this.refusalReadAt = Date.now()
    const before = this.refusals
    const after = readVersionRefusals(peers, grants)
    // A refusal that cleared takes its notice with it: a later refusal is told again.
    const told = this.told()
    const cleared = [...told].filter(([identity, since]) => after.get(identity)?.since !== since).map(([identity]) => identity)
    for (const identity of cleared) told.delete(identity)
    if (cleared.length) this.saveTold()
    if (before && sameRefusals(before, after)) return
    this.refusals = after
    // A pairing cut off leaves `online` (and the bridge hears it goes offline), one that agreed a version comes back:
    // its status follows here, and the bridge follows the status.
    this.changed()
  }

  /**
   * The refusals as a window last read them: read again when that read is older than `refusalFreshMs` (Settings
   * opening reads the status), as well as every `refusalReadMs` and after the events that may change one.
   */
  private freshRefusals(): void {
    if (Date.now() - this.refusalReadAt >= engineLimits().refusalFreshMs) this.rereadRefusals()
  }

  /** The helper running now, when it has relays. */
  private relayHelper(): EngineHelper {
    this.require()
    const helper = this.helper
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    if (this.relayView === null)
      throw new NetError('bad_request', 'Update Mousse to use relays.', {
        details: { reason: 'no_relays' }
      })
    return helper
  }

  /** One own relay as the helper said it (`relay.enroll`, `relay.rotate`, `relay.state`). */
  private relayInfo(helper: EngineHelper, value: unknown): void {
    const relay = readRelayInfo(value, Date.now())
    if (!relay || this.helper !== helper) return
    this.relayView ??= { available: true, relays: new Map(), peers: new Map(), grants: new Map() }
    this.relayView.relays.set(relay.id, relay)
    this.changed()
  }

  /**
   * The helper's relay events: an own relay's state is applied; for the rest, only the list each one changes is
   * read again (a pairing's relay info: `peers.list`; who fits within the relay limit: `grants.list`).
   */
  private relayEvent(helper: EngineHelper, event: Record<string, unknown>): void {
    if (this.helper !== helper || this.relayView === null) return
    switch (event.ev) {
      case 'relay.state':
        return this.relayInfo(helper, event.relay)
      case 'peer.manifest':
      case 'peer.relay.offered':
        return this.rereadRelays('peers')
      // A caller key, or a pairing made or removed here, moves which callers fit within the relay limit.
      case 'peer.keys':
      case 'enrolled':
      case 'grant.closed':
        return this.rereadRelays('grants')
    }
  }

  /**
   * Reads the named relay lists again: the requests of `relayReadDebounceMs` are gathered into one read of each list
   * asked for, one read at a time.
   */
  private rereadRelays(...lists: RelayList[]): void {
    if (!this.helper || this.relayView === null) return
    for (const list of lists.length ? lists : RELAY_LISTS) this.relayWanted.add(list)
    if (this.relayTimer || this.relayReading) return
    this.relayTimer = setTimeout(() => {
      this.relayTimer = undefined
      const helper = this.helper
      const wanted = new Set(this.relayWanted)
      this.relayWanted.clear()
      if (!helper || !wanted.size) return
      this.relayReading = this.readRelays(helper, wanted)
        .catch(() => undefined)
        .finally(() => {
          this.relayReading = undefined
          // Only the lists asked for meanwhile: none asked for would read all three.
          if (this.relayWanted.size) this.rereadRelays(...this.relayWanted)
        })
    }, engineLimits().relayReadDebounceMs)
    this.relayTimer.unref?.()
  }

  /**
   * The relay lists in `wanted`. A helper that refuses `relay.list` has no relays; one that fails it otherwise (just
   * started, busy) is asked again `relayReadRetryMs` later, at most `relayReadTries` times.
   */
  private async readRelays(helper: EngineHelper, wanted: Set<RelayList>): Promise<void> {
    let list: Record<string, unknown> | undefined
    if (wanted.has('relays') || this.relayView === undefined) {
      const { relayReadTries, relayReadRetryMs } = engineLimits()
      for (let attempt = 1; ; attempt++) {
        try {
          list = await helper.request('relay.list')
          break
        } catch (error) {
          if (this.helper !== helper) return
          if (helperCode(error) === 'unknown_op') {
            this.relayView = null
            this.changed()
            return
          }
          if (attempt >= relayReadTries) return
          await new Promise((resolve) => setTimeout(resolve, relayReadRetryMs))
          if (this.helper !== helper) return
        }
      }
    }
    const [peers, grants] = await Promise.all([
      wanted.has('peers') || this.relayView === undefined
        ? helper.request('peers.list').catch(() => undefined)
        : undefined,
      wanted.has('grants') || this.relayView === undefined
        ? helper.request('grants.list').catch(() => undefined)
        : undefined
    ])
    if (this.helper !== helper) return
    const before = this.relayView
    this.relayView = {
      available: list ? list.available !== false : (before?.available ?? true),
      relays: list ? readRelayList(list, Date.now()) : (before?.relays ?? new Map()),
      peers: peers ? readPeerRelays(peers) : (before?.peers ?? new Map()),
      grants: grants ? readGrantRelays(grants) : (before?.grants ?? new Map())
    }
    // Allowed without asking first, so no window is shown a card for a relay about to be allowed.
    this.autoAllowRelays()
    this.deviceWays.enforce()
    this.changed()
  }

  /** Drops from each pairing's stored addresses and approved routes the ones the helper keeps a tombstone for. */
  private dropRemoved(answer: unknown): void {
    const started = this.started
    const list = (answer as { approvals?: unknown } | undefined)?.approvals
    if (!started || !Array.isArray(list)) return
    const removed = new Map<string, Set<string>>()
    for (const item of list as Array<Record<string, unknown>>) {
      if (item?.source !== 'removed' || typeof item.identity !== 'string' || typeof item.destination !== 'string') continue
      const key = item.identity.toLowerCase()
      if (!removed.has(key)) removed.set(key, new Set())
      removed.get(key)!.add(item.destination)
    }
    let changed = false
    for (const row of started.peers.all()) {
      const gone = removed.get(row.endpoint.toLowerCase())
      if (!gone) continue
      const addresses = row.addresses ?? []
      if (addresses.some((address) => gone.has(storedRoute(address)))) {
        started.peers.setAddresses(row.localId, addresses.filter((address) => !gone.has(storedRoute(address))))
        changed = true
      }
      const approved = row.approved ?? []
      if (approved.some((address) => gone.has(address))) {
        started.peers.update(row.localId, { approved: approved.filter((address) => !gone.has(address)) })
        changed = true
      }
    }
    if (changed) this.changed()
  }

  /** Why a pairing's offered relay route is allowed without asking (the relay trust rule), if it is. */
  private relayTrusted(identity: string, route: PeerRelayView['routes'][number]): RelayTrust | undefined {
    return relayTrust(this.relayView ?? undefined, identity, route, {
      dismissed: this.dismissed(),
      fromAccount: (endpoint) => {
        const row = this.started?.peers.byEndpoint(endpoint)
        return row?.source === 'account' || !!row?.accountGrant
      }
    })
  }

  /**
   * Allows, without asking, each relay route a pairing offers that the trust rule allows (`relayTrust`): through the
   * same `peer.relay.allow` as Allow, once per route until the helper says hello again. One that fails, or that the
   * helper still lists as waiting, is asked about instead.
   */
  private autoAllowRelays(): void {
    const started = this.started
    const view = this.relayView
    if (!started || !view || !this.helper) return
    // The owner's Not now answers can't be read: nothing is allowed on its own.
    this.dismissed()
    if (this.dismissedUnreadable) return
    for (const row of started.peers.all()) {
      if (!started.peers.serving(row.localId) || row.waysOff?.relay) continue
      for (const route of view.peers.get(row.endpoint.toLowerCase())?.routes ?? []) {
        const key = dismissKey(row.endpoint, route.destination)
        if (this.autoAllowed.has(key) || !this.relayTrusted(row.endpoint, route)) continue
        this.autoAllowed.set(key, 'pending')
        void this.allowRelay(row.localId, route.destination, true).then(
          () => this.autoAllowed.set(key, 'done'),
          () => {
            this.autoAllowed.set(key, 'failed')
            this.changed()
          }
        )
      }
    }
  }

  /** Whether a connection runs through a Mousse relay now, as the helper names its route. */
  private mousseRelayInUse(): boolean {
    return !!this.started?.sessions.openRoutes().some(({ route }) => route.kind === 'relay' && route.relayKind === 'mousse')
  }

  // ---------------------------------------------------------------- this computer's routes (Phase 1b §1.5)

  /** This computer's own routes as its helper keeps them (`hello.routes_config`), once it has said them. */
  reach(): NetEngineReach | undefined {
    const helper = this.helper
    if (!helper?.ready()) return undefined
    return readReach(helper.info.routes_config, helper.info)
  }

  /**
   * Settings → Reach: saves this computer's routes (`routes.config`). A change that needs new listeners
   * (`restart_needed`: LAN, tailnet, port, the first or last port forward or tunnel) restarts this profile's
   * helper, about a second offline (§1.5's one rule); any other change shows in the next invitation.
   */
  async setReach(change: Partial<NetEngineReach>): Promise<{ restarted: boolean }> {
    const kept = existsSync(this.networkClosedPath)
    // Kept first: saving may restart the helper, and the new one would open this computer again (`openToNetwork`).
    if (change.lan === false) atomicWriteJsonSync(this.networkClosedPath, { closed: true })
    try {
      const answer = await this.saveReach(change)
      if (change.lan) rmSync(this.networkClosedPath, { force: true })
      return answer
    } catch (error) {
      if (change.lan === false && !kept) rmSync(this.networkClosedPath, { force: true })
      throw error
    }
  }

  /** There while the owner has "Same Wi-Fi or network" turned off by hand. */
  private get networkClosedPath(): string {
    return join(this.directory, 'network-closed.json')
  }

  /**
   * Signed in to Mousse ID, this computer is open to its own network, unless its owner turned that off: its devices
   * link by themselves, and two in one house keep working while Mousse's servers can't be reached. Not before
   * `keepShownReach` is through with `helper`, so the two never save over each other.
   */
  private async openToNetwork(): Promise<void> {
    if (!this.helper?.ready() || this.reachKept !== this.helper || !this.plus.linked()) return
    if (this.reach()?.lan !== false || existsSync(this.networkClosedPath)) return
    await this.saveReach({ lan: true })
  }

  private async saveReach(change: Partial<NetEngineReach>): Promise<{ restarted: boolean }> {
    this.require()
    const helper = this.helper
    if (!helper?.ready()) throw new NetError('peer_offline', 'Turn networking on first.')
    const fields = reachRequest(change)
    let answer: Record<string, unknown>
    try {
      answer = await helper.request('routes.config', fields)
    } catch (error) {
      throw reachError(error)
    }
    // The reply carries the saved config and what this computer advertises with it: a change that needs no restart
    // shows in the next invitation, and what this computer may share follows it now.
    const saved = answer.config && typeof answer.config === 'object' ? answer.config : undefined
    if (saved) helper.info.routes_config = saved
    if (Array.isArray(answer.routes)) helper.info.routes = strings(answer.routes)
    this.changed()
    if (answer.restart_needed !== true) return { restarted: false }
    await this.restartHelper()
    return { restarted: true }
  }

  async removeHostTunnel(route: string): Promise<void> {
    const tunnels = this.reach()?.tunnels
    if (!tunnels?.includes(route)) return
    await this.saveReach({ tunnels: tunnels.filter((tunnel) => tunnel !== route) })
  }

  /**
   * Test on one of this computer's routes (`routes.test`): the helper dials its own route, pinned to itself, and
   * closes after step 1. Saving never waits for it (§1.5).
   */
  async testRoute(route: string): Promise<{ ok: boolean; ms?: number; reason?: string }> {
    const helper = this.helper
    if (!helper?.ready()) throw new NetError('peer_offline', 'Turn networking on first.')
    const typed = ownerRoute(route)
    const parsed = typed ? parseRoute(typed) : undefined
    if (!parsed || parsed.kind === 'ssh')
      throw new NetError('bad_request', "That isn't an address this computer listens on.", {
        details: { reason: 'bad_route' }
      })
    try {
      const answer = await helper.request(
        'routes.test',
        { route: typed },
        engineLimits().routeTestDeadlineMs
      )
      return answer.ok === true
        ? { ok: true, ...(typeof answer.ms === 'number' ? { ms: answer.ms } : {}) }
        : {
            ok: false,
            reason: typeof answer.reason === 'string' ? answer.reason : 'unreachable'
          }
    } catch (error) {
      return { ok: false, reason: helperCode(error) ?? 'unreachable' }
    }
  }

  /**
   * This profile's helper stops and starts again (a routes change that needs new listeners, a new Plus address). It
   * does not start again when networking was switched off or is stopping meanwhile.
   */
  async restartHelper(): Promise<void> {
    const supervisor = this.supervisor
    if (!supervisor) return
    await supervisor.stop()
    if (this.supervisor === supervisor && this.started && !this.started.ending && this.settings()?.enabled)
      supervisor.start()
  }

  /**
   * This computer's routes a joiner may also share in pairback (§1.3): what it advertises outside the automatic
   * rule (tailnet and public addresses, tunnels). None is sent unless ticked.
   */
  shareable(): string[] {
    return this.routes().filter((route) => {
      const parsed = parseRoute(route)
      return !!parsed && (parsed.kind === 'tcp' || parsed.kind === 'wss') && !automatic(route)
    })
  }

  /**
   * Connect on a ticket (§1.3): its destinations are approved, and `share` (some of `shareable()`, ticked under
   * "Also share") goes in pairback beside this computer's LAN routes. `arrival: 'link'`: it came as a Send link
   * (§5.3), whatever its kind says. `back: false` pairs one way: this computer uses the other and lets nothing in.
   */
  async join(
    ticket: string,
    share: readonly string[] = [],
    arrival?: 'link',
    back = true,
    confirmed?: string
  ): Promise<EnginePeerRow> {
    const started = this.require()
    const allowed = this.shareable()
    const unknown = share.find((route) => !allowed.includes(route))
    if (unknown !== undefined)
      throw new NetError('bad_request', "That isn't one of this computer's addresses.", {
        details: { reason: 'bad_share' }
      })
    // Both ways: the other computer reaches this one the way this one reaches it, without a tick.
    const shared = back ? [...new Set([...this.sameWays(ticket), ...share])] : [...share]
    await this.tellName()
    return started.pairing.join(ticket, {
      share: shared,
      ...(arrival ? { arrival } : {}),
      ...(confirmed ? { confirmed } : {}),
      ...(back ? {} : { back: false })
    })
  }

  /** "How will it connect?": each way and whether a code made for it now would work (`routes.available`). */
  async waysAvailable(): Promise<NetEngineWayReadiness[]> {
    const helper = this.running()
    const answer = await helper.request('routes.available')
    return (Array.isArray(answer.ways) ? answer.ways : []).flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return []
      const way = (entry as Record<string, unknown>).way
      const state = (entry as Record<string, unknown>).state
      const reason = (entry as Record<string, unknown>).reason
      const routes = (entry as Record<string, unknown>).routes
      if (!isNetEngineWay(way) || (state !== 'ready' && state !== 'off' && state !== 'unavailable')) return []
      return [
        {
          way,
          state,
          ...(typeof reason === 'string' && reason ? { reason } : {}),
          routes: strings(Array.isArray(routes) ? routes : [])
        }
      ]
    })
  }

  /** What `node` hears of how it may dial this computer: the addresses of the ways that are on for it, and those off. */
  private async reachFor(node: NodeId): Promise<BridgeReach | undefined> {
    const row = this.started?.peers.serving(node)
    if (!row) return undefined
    const off = this.deviceWays.off(row)
    const ways = await this.waysAvailable().catch(() => undefined)
    return ways && {
      addresses: ways.filter(({ way, state }) => state === 'ready' && reaches(way) && !off.includes(way)).flatMap(({ routes }) => routes),
      off
    }
  }

  /**
   * A pasted or scanned link, read without a byte on the network (`join.check`): which computer, and which of its
   * routes this computer could use.
   */
  async joinCheck(ticket: string, arrival: 'scan' | 'link', confirmed?: string): Promise<NetEngineJoinCheck> {
    const facts = readTicket(ticket)
    const helper = this.running()
    const answer = await helper.request('join.check', {
      ticket: facts.fragment,
      arrival,
      ...(confirmed ? { confirmed } : {})
    })
    const hints = readJoinHints(answer)
    return {
      kind: typeof answer.kind === 'number' ? answer.kind : (facts.kind ?? 1),
      ...(facts.name ? { name: facts.name } : {}),
      // The helper's reading of the ticket's host, else the same derivation here.
      device: typeof answer.host_device === 'string' ? answer.host_device : shortDeviceId(facts.host),
      ...(answer.needs_confirm === true ? { needsConfirm: true } : {}),
      ...(typeof answer.host_device === 'string' ? { hostDevice: answer.host_device } : {}),
      hints
    }
  }

  /** The probes running, by the window call that asked: Check again or a closed dialog cancels its own. */
  private readonly probes = new Map<string, number>()

  /**
   * Whether that computer answers from here (`join.probe`): only private addresses and the hints the person approved
   * are dialled, at most the helper's bound. `reachable: true` is the only answer that claims it can be reached.
   */
  async joinProbe(
    ticket: string,
    arrival: 'scan' | 'link',
    signal?: AbortSignal,
    confirmed?: string
  ): Promise<NetEngineJoinProbe> {
    const facts = readTicket(ticket)
    const helper = this.running()
    const key = facts.hash
    const earlier = this.probes.get(key)
    if (earlier) void helper.request('join.probe.cancel', { probe: earlier }).catch(() => undefined)
    let id: number | undefined
    const cancel = (): void => {
      if (id !== undefined) void helper.request('join.probe.cancel', { probe: id }).catch(() => undefined)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const answer = await helper.requestWithId(
        'join.probe',
        // Nothing approved yet: Connect approves the ticket's destinations, so a check dials private ones only.
        { ticket: facts.fragment, arrival, ...(confirmed ? { confirmed } : {}) },
        engineLimits().joinProbeDeadlineMs,
        (sent) => {
          id = sent
          this.probes.set(key, sent)
        }
      )
      if (answer.reachable === true && typeof answer.route === 'string')
        return {
          reachable: true,
          route: answer.route,
          ...(typeof answer.ms === 'number' ? { ms: answer.ms } : {})
        }
      const reason = typeof answer.reason === 'string' ? answer.reason : 'unknown'
      return answer.reachable === false ? { reachable: false, reason } : { reachable: null, reason }
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (id !== undefined && this.probes.get(key) === id) this.probes.delete(key)
    }
  }

  /** Check again, or a dialog closed: the probe running for that link stops. Answers whether one was running. */
  async cancelProbe(ticket: string): Promise<boolean> {
    const key = readTicket(ticket).hash
    const id = this.probes.get(key)
    if (id === undefined || !this.helper) return false
    this.probes.delete(key)
    const answer = await this.helper.request('join.probe.cancel', { probe: id }).catch(() => ({}))
    return (answer as Record<string, unknown>).cancelled === true
  }

  /** The helper running now, once it has answered `hello`: it takes no other request before. */
  private running(): EngineHelper {
    this.require()
    const helper = this.helper
    if (!helper?.ready()) throw new NetError('peer_offline', 'Networking is starting.')
    return helper
  }

  // ---------------------------------------------------------------- Add over SSH (Phase 1b §3.4)

  /**
   * Set by the daemon: B's SSH request journal, this profile's selector, and the lock of a remote computer that its
   * prepares (on any profile) and its removals here share (§3.6).
   */
  sshHost?: {
    requests: SshRequestStore
    selector(): string
    locked<T>(joiner: string, work: () => Promise<T>): Promise<T>
  }
  private sshFlow?: SshAdd

  /** A's side of Add over SSH. */
  sshAdd(): SshAdd {
    this.sshFlow ??= new SshAdd({
      peers: this.require().peers,
      helper: () => this.helper,
      identity: () => String(this.helper?.info.identity ?? ''),
      name: () => this.selfName(),
      limits: () => {
        const limits = engineLimits()
        return { deadlineMs: limits.sshRequestDeadlineMs, maxAgeSecs: limits.sshRequestMaxAgeSecs }
      },
      changed: () => this.changed(),
      now: () => Date.now() / 1000,
      exclusive: (endpoint, work) => (this.sshHost ? this.sshHost.locked(endpoint, work) : work()),
      settled: async (endpoint) => this.started?.pairing.settled(endpoint),
      unblock: (node) => this.unblock(node),
      isBlocked: (node) => !!this.started?.rt.policy.isBlocked(node),
      joined: (row) => {
        this.started?.pairing.unpark(row.localId)
        if (!this.started?.sessions.online(row.localId))
          void this.helper?.dial(row.endpoint, row.localId).catch(() => undefined)
      },
      park: (node, why) => this.started?.pairing.park(node, why),
      trusted: (routeId, host) => {
        // Only the pairings whose SSH route goes to that host: another host's key is still unchecked.
        const started = this.started
        for (const row of started?.peers.all() ?? [])
          if (row.ssh && (row.ssh.routeId === routeId || (!!host && row.ssh.host === host)))
            started!.pairing.unpark(row.localId)
      }
    })
    return this.sshFlow
  }

  /**
   * Connect in Add over SSH (§3.4 step 3). A computer this one already pairs with only gets the SSH route: it holds
   * B's pin and is granted already (§3.4, "SSH connections per add").
   */
  async sshConnect(choice: Parameters<SshAdd['connect']>[0]): Promise<EnginePeerRow> {
    const started = this.require()
    // Route setup, whichever way it goes: a computer already paired gets only the SSH route.
    // The list session 1 answered in this add: Connect signs in once more only for prepare (§3.4: four
    // connections per add).
    const profile = choice.selector
      ? this.sshAdd()
          .listedProfiles(choice.routeId)
          ?.profiles.find((item) => item.selector === choice.selector)
      : undefined
    const known = profile?.identity ? started.peers.serving(profile.identity as NodeId) : undefined
    const paired = profile?.identity ? started.peers.byEndpoint(profile.identity) : known
    // One this computer doesn't use now, or that no longer accepts it, is let in again by the other computer first.
    if (paired && paired.state === 'connected' && paired.source !== 'ssh' && !paired.notAccepted && directionOf(paired) !== 'in') {
      const ssh = {
        requestId: paired.receipt ?? '',
        routeId: choice.routeId,
        selector: choice.selector,
        target: choice.target,
        host: choice.host,
        user: choice.user,
        shell: choice.shell ?? this.sshAdd().shellFor(choice.routeId)
      }
      const { ssh: _on, ...waysOff } = paired.waysOff ?? {}
      started.peers.update(paired.localId, { ssh, waysOff })
      await this.setAddresses({ ...paired, ssh, waysOff }, paired.addresses ?? [])
      return started.peers.get(paired.localId)!
    }
    return this.sshAdd().connect(choice)
  }

  /**
   * B's engine as `prepare` uses it (§3.4 step 4): its row for A, the row it writes, the grant it saves.
   */
  prepareEngine(): PrepareEngine {
    const started = this.require()
    const helper = () => {
      if (!this.helper) throw new NetError('peer_offline', 'Networking is starting.')
      return this.helper
    }
    // Added over SSH from the other computer, by a person signed in to this one: that way is on again, and no block stays.
    const sshOn = (row: EnginePeerRow): void => {
      const { ssh: off, ...waysOff } = row.waysOff ?? {}
      if (off) started.peers.update(row.localId, { waysOff })
      this.unblock(row.localId)
    }
    return {
      identity: String(this.helper?.info.identity ?? ''),
      name: this.selfName(),
      rowFor: (joiner) => {
        // The row serving that computer; else one being removed, which the request waits for (busy). A row made with
        // this computer's old key, or one a newer pairing replaced, holds no grant here: a new request makes a new one.
        const rows = started.peers.all().filter((item) => item.endpoint === joiner)
        const row = rows.find((item) => isServingState(item.state)) ?? rows.find((item) => item.state === 'removing')
        if (!row) return undefined
        return {
          key: row.localId,
          state: row.state,
          ...(row.source === 'ssh' && row.ssh?.requestId ? { requestId: row.ssh.requestId } : {}),
          ...(row.grant ? { grant: row.grant } : {})
        }
      },
      writeOwnRow: (request) => {
        // Only the overwrite control reaches here with a row for A: it is lost, as an overwrite would lose it. The
        // access its owner chose is not.
        const earlier = started.peers.byEndpoint(request.joiner)
        const from = started.peers.earlierAccess(request.joiner)
        const kept = from && started.peers.savedAccess(from)
        const lost = from && started.peers.lostAccess(from)
        if (earlier) started.peers.prune(earlier.localId)
        started.pairing.forgetOwed(request.joiner)
        const row = started.peers.add({
          endpoint: request.joiner,
          fingerprint: fingerprintOf(request.joiner),
          grant: '',
          name: request.joinerName,
          state: 'ssh_granting',
          source: 'ssh',
          receipt: request.requestId,
          ssh: { requestId: request.requestId, issuedAt: request.issuedAt },
          pairedAt: Date.now()
        })
        // A computer that added this one over SSH starts at Full control, saved before its grant.
        started.rt.policy.set(row.localId, { ...(kept ?? accessPreset('full').fields), blocked: false })
        if (lost) started.peers.update(row.localId, { hadAccess: lost })
        this.helper?.claim(request.joiner)
        this.changed()
        return row.localId
      },
      grantAdd: async (request) => {
        const row = started.peers.byEndpoint(request.joiner)
        if (row) await started.pairing.finishOldGrant(row.localId)
        // The computer that added this one over SSH reaches it over its SSH route only.
        const answer = await helper().request('grant.add', {
          identity: request.joiner,
          name: request.joinerName,
          receipt: request.requestId,
          role: grantRole(),
          ways: ['ssh']
        })
        if (typeof answer.grant !== 'number' && typeof answer.grant !== 'string')
          throw new NetError('internal', 'The helper named no grant.')
        return String(answer.grant)
      },
      setRowGrant: (key, grant) => {
        const row = started.peers.serving(key as NodeId)
        if (!row) return
        sshOn(row)
        if (row.source === 'ssh' && directionOf(row) === 'in') started.peers.update(row.localId, { grant })
        // A row of a device this computer only used, or whose grant is gone: it uses this computer now too, at the
        // level kept for it here.
        else
          started.peers.update(row.localId, {
            grant,
            inUnused: null,
            accountGrant: null,
            ...(row.source === 'ssh' ? { source: null, state: 'connected' as const } : {}),
            ...(row.state === 'consented'
              ? { state: 'connected' as const, ways: 'in' as const, oneWay: null, ticket: null, arrival: null, confirmed: null, link: null }
              : row.source === 'ssh' || row.ways === 'out'
                ? { ways: null }
                : {})
          })
        this.helper?.claim(row.endpoint)
        this.changed()
      },
      allowSsh: async (key) => {
        const row = started.peers.serving(key as NodeId)
        if (!row?.grant) return
        sshOn(row)
        const listed = await helper().request('grants.list')
        const held = (Array.isArray(listed.grants) ? listed.grants : []).find(
          (grant: Record<string, unknown>) => String(grant.grant) === row.grant
        )
        const ways = readGrantWays(held?.ways)
        if (ways && !ways.includes('ssh')) await this.grantWays.set(row.grant, [...ways, 'ssh'])
      },
      granted: (key) => {
        started.peers.advance(key as NodeId, ['ssh_granting'], { state: 'ssh_granted' })
        this.changed()
      },
      grantLive: async (grantId) => {
        const listed = await helper().request('grants.list')
        return (Array.isArray(listed.grants) ? listed.grants : []).some(
          (grant: Record<string, unknown>) => String(grant.grant) === grantId
        )
      },
      rowGrant: (key) => {
        const row = started.peers.serving(key as NodeId)
        return row?.grant || undefined
      },
      rowState: (key) => started.peers.get(key as NodeId)?.state
    }
  }

  /**
   * §3.4 step 3: networking on if it was off, with nothing advertised (loopback only, no LAN, no tailnet), and its
   * helper running, within `timeoutMs`.
   */
  async quietNetworking(timeoutMs: number): Promise<void> {
    const wasOn = !!this.settings()?.enabled
    if (!wasOn) await this.switchOn()
    const until = Date.now() + timeoutMs
    const running = async () => {
      while (!this.helper || this.helperStatus().state !== 'running') {
        if (Date.now() > until)
          throw new NetError('deadline_exceeded', 'Networking did not start in time.', {
            details: { reason: 'remote_failed' }
          })
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    await running()
    if (!wasOn && this.helper) {
      await this.saveReach({ lan: false, tailnet: false, public: [], tunnels: [] })
      await running()
    }
  }

  /** After each hello: A repeats `prepare` for its unconfirmed SSH rows; B settles its `ssh_granting` rows. */
  private recoverSsh(): void {
    const started = this.started
    if (!started) return
    const now = Date.now() / 1000
    const maxAge = engineLimits().sshRequestMaxAgeSecs
    for (const row of started.peers.all()) {
      if (row.source !== 'ssh') continue
      if (row.state === 'ssh_requested')
        void this.sshAdd()
          .prepare(row)
          .catch(() => undefined)
      if (row.state !== 'ssh_granting' || !this.sshHost) continue
      const request = row.ssh?.requestId ? this.sshHost.requests.get(row.ssh.requestId) : undefined
      if (request?.grantId) {
        started.peers.update(row.localId, { grant: request.grantId })
        started.peers.advance(row.localId, ['ssh_granting'], { state: 'ssh_granted' })
      } else if (!request || now - request.issuedAt > maxAge)
        void this.expireSshRow(row).catch(() => undefined)
    }
    this.changed()
  }

  /**
   * B: an `ssh_granting` row whose request is gone or past its age (§3.6), under the lock of that computer. A grant
   * the request saved before recording it is found by identity and receipt and removed, the request reads
   * `removed`, then the row goes: nothing is left for host recovery to take for an owed pairing.
   */
  private async expireSshRow(row: EnginePeerRow): Promise<void> {
    const host = this.sshHost
    const started = this.started
    if (!host || !started || !row.endpoint) return
    await host.locked(row.endpoint, async () => {
      const helper = this.helper
      const now =
        this.started === started && !started.ending ? started.peers.get(row.localId) : undefined
      if (!helper || now?.state !== 'ssh_granting') return
      const requestId = now.ssh?.requestId
      if (requestId) {
        const listed = await helper.request('grants.list')
        for (const grant of Array.isArray(listed.grants) ? listed.grants : [])
          if (grant?.identity === now.endpoint && grant.receipt === requestId)
            await helper.request('grant.remove', { grant: grant.grant })
        if (host.requests.get(requestId)) host.requests.update(requestId, { state: 'removed' })
      }
      if (this.started !== started || started.ending) return
      started.peers.prune(now.localId)
      this.changed()
    })
  }

  /** What a ticket would do before Connect (§1.3): its destinations by class, and what this computer may share. */
  joinPreview(ticket: string): NetEngineJoinPreview {
    const facts = readTicket(ticket)
    const loopback = !packagedBuild()
    return {
      ...(facts.name ? { name: facts.name } : {}),
      device: shortDeviceId(facts.host),
      kind: facts.kind ?? 1,
      invitation: facts.invitation,
      ...(facts.expiresAt !== undefined && facts.expiresAt * 1000 <= Date.now()
        ? { expired: true }
        : {}),
      ...(this.helper?.info.identity === facts.host ? { own: true } : {}),
      // A loopback hint a check maps to another class reads as that class, and needs Connect as it would.
      destinations: ticketDestinations(facts.routes, loopback).map((item) => {
        // A relay hint goes to the window with no address: it may be a hosted relay's, which only the helper can tell.
        if (item.cls === 'relay') return { route: 'relay', label: 'a relay', cls: 'relay', automatic: false }
        const mapped = loopbackClass(item.route)
        return { ...item, ...(mapped ? { cls: mapped } : {}), automatic: automatic(item.route) }
      }),
      sameWay: this.sameWays(ticket).flatMap((route) => this.shareEntry(route)),
      shareable: this.shareable()
        .filter((route) => !this.sameWays(ticket).includes(route))
        .flatMap((route) => this.shareEntry(route))
    }
  }

  /** One of this computer's routes as the Connect dialog shows it, with its class; none for a forbidden one. */
  private shareEntry(route: string): Array<{ route: string; label: string; cls: RouteClass }> {
    const parsed = parseRoute(route)
    const cls = loopbackClass(route) ?? (parsed ? routeClass(parsed) : 'forbidden')
    return cls === 'forbidden' ? [] : [{ route, label: routeText(route), cls }]
  }

  /**
   * This computer's routes of the kinds the ticket reaches the other computer by (§1.3): a computer reached over
   * Tailscale reaches this one over Tailscale too. With "Also let" they go in pairback without a tick, beside the LAN
   * routes that always go; the other kinds stay under "Also share".
   */
  private sameWays(ticket: string): string[] {
    let hints: string[]
    try {
      hints = readTicket(ticket).routes
    } catch {
      return []
    }
    const kinds = new Set<string>(
      ticketDestinations(hints, !packagedBuild())
        .map((item) => loopbackClass(item.route) ?? item.cls)
        .filter((cls) => cls !== 'relay' && cls !== 'lan')
    )
    return this.shareable().filter((route) => this.shareEntry(route).some((entry) => kinds.has(entry.cls)))
  }

  /** The other computer of a pairing: its endpoint id and name, for "Remove on all my hosts". */
  device(node: NodeId): { identity: string; name: string } {
    const row = this.require()
      .peers.all()
      .find((r) => r.localId === node && r.state !== 'removed' && !isEnded(r))
    if (!row) throw new NetError('bad_request', 'No such device.')
    return { identity: row.endpoint, name: row.name }
  }

  /** A paired computer's name by its endpoint id. */
  private peerName(identity: string): string | undefined {
    return this.started?.peers.all().find((r) => r.endpoint === identity && r.state !== 'removed' && !isEnded(r))
      ?.name
  }

  /** Where this computer's helper listens, as it said in `hello`. */
  private routes(): string[] {
    const routes: unknown = this.helper?.info.routes
    return Array.isArray(routes)
      ? routes.filter((route): route is string => typeof route === 'string')
      : []
  }

  /**
   * Whether another profile of this installation (so of this OS account) has the switch on as well as this one:
   * profiles under one OS account can read each other's files and keys.
   */
  sharedAccount(): boolean {
    if (!this.settings()?.enabled) return false
    const home = resolve(this.options.profileDir)
    const nested = basename(dirname(home)) === 'profiles'
    const installation = nested ? dirname(dirname(home)) : home
    const homes = [installation]
    try {
      for (const name of readdirSync(join(installation, 'profiles')))
        homes.push(join(installation, 'profiles', name))
    } catch {
      // No other profiles.
    }
    return homes.some((other) => resolve(other) !== home && engineOn(other))
  }

  /**
   * Add address on a device's row: the other computer is dialled at `address` too, beside what the local network
   * finds. Every owner kind of §1.3 but `ssh` (Add over SSH sets that up): `host:port` or `tcp://` (LAN, tailnet,
   * internet or a name), a tunnel's `https://` or `wss://` URL, or a tunnel client's loopback `ws://`. The owner's
   * entry is its approval. A 1.0 helper takes private-range addresses only (1a §5.3). `replaces`: one of its addresses
   * that this takes the place of.
   */
  async addAddress(node: NodeId, address: string, replaces?: string): Promise<void> {
    const started = this.require()
    const row = started.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    this.refuseCutOff(node)
    // Direct QUIC is a way with no address: the helper refuses it without a relay route, and says why.
    const route = address.trim().toLowerCase() === 'quic' || address.trim() === QUIC_ROUTE ? QUIC_ROUTE : ownerRoute(address)
    if (!route)
      throw new NetError(
        'bad_request',
        /^ssh:|@/.test(address.trim())
          ? 'Use Add over SSH for an SSH address.'
          : 'Use an address and port, like 192.168.1.20:47100, or a tunnel URL.',
        { details: { reason: 'bad_address' } }
      )
    await this.deviceWays.turn(node, async () => {
      const now = started.peers.serving(node)
      if (!now) throw new NetError('bad_request', 'Unknown device.')
      this.deviceWays.refuseOff(now, route)
      const gone = [route, ...(replaces ? [storedRoute(replaces)] : [])]
      await this.setAddresses(now, storedRoutes([...(now.addresses ?? []).filter((known) => !gone.includes(storedRoute(known))), route]))
      started.peers.update(node, { typed: [...(now.typed ?? []).filter((known) => known !== route), route] })
      if (replaces && storedRoute(replaces) !== route) await this.removeRouteNow(node, replaces)
    })
  }

  /**
   * Remove on one of a device's routes (an address, a pairing's route, a relay, Direct QUIC): the helper leaves a
   * tombstone (`peer.route.remove`), so no manifest, pairing, learned address or restart brings it back.
   */
  removeRoute(node: NodeId, destination: string): Promise<void> {
    return this.deviceWays.turn(node, () => this.removeRouteNow(node, destination))
  }

  private async removeRouteNow(node: NodeId, destination: string): Promise<void> {
    const started = this.require()
    const row = started.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    this.refuseCutOff(node)
    const helper = this.helper
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    // It would be back with the next thing the device says.
    if (row.reach?.addresses.includes(destination))
      throw new NetError('bad_request', `${row.name} gives this address itself. Turn that way off for it instead.`, {
        details: { reason: 'said_there' }
      })
    // A relay (a Mousse relay by its opaque key) must be one this pairing's relays offer, as Stop using checks.
    const relay = relayDestination(destination) ? this.relayRoute(node, destination).parsed.destination : undefined
    const target = relay ?? destination
    await helper.request('peer.route.remove', { identity: row.endpoint, destination: target })
    // The helper's tombstone is the removal; what follows only mirrors it here. A Not now that can't be saved is still
    // kept for this run, the rest is cleaned up, and the save's error is returned last.
    let unsaved: unknown
    if (relay) {
      // The owner's no for this relay is kept here too, so an offer of it never asks again, restarts included.
      try {
        this.setDismissed(row.endpoint, relay, true)
      } catch (error) {
        unsaved = error
      }
      const route = this.relayView?.peers
        .get(row.endpoint.toLowerCase())
        ?.routes.find((item) => item.destination === relay)
      if (route) {
        route.approved = false
        delete route.source
      }
    }
    // Read again: an add while the helper answered is kept.
    const current = started.peers.serving(node) ?? row
    if ((current.addresses ?? []).some((known) => storedRoute(known) === storedRoute(target)))
      started.peers.setAddresses(
        current.localId,
        (current.addresses ?? []).filter((known) => storedRoute(known) !== storedRoute(target))
      )
    if (current.typed?.some((known) => storedRoute(known) === storedRoute(target)))
      started.peers.update(current.localId, { typed: current.typed.filter((known) => storedRoute(known) !== storedRoute(target)) })
    // A pairing's own route that was removed is no longer one of its approved routes either.
    if ((current.approved ?? []).includes(target))
      started.peers.update(current.localId, {
        approved: (current.approved ?? []).filter((known) => known !== target)
      })
    this.changed()
    this.rereadRelays('peers')
    if (unsaved) throw unsaved
  }

  /**
   * Use on "Addresses <B> offered" (§1.3): the routes the other computer offered in pairback become owner
   * addresses, approved by this tap, and are dialled from now on.
   */
  useOffered(node: NodeId): Promise<void> {
    return this.deviceWays.turn(node, () => this.useOfferedNow(node))
  }

  private async useOfferedNow(node: NodeId): Promise<void> {
    const started = this.require()
    const row = started.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    this.refuseCutOff(node)
    const offered = row.offered ?? []
    if (!offered.length) return
    const addresses = [...(row.addresses ?? [])]
    for (const route of offered) if (!addresses.includes(route)) addresses.push(route)
    await this.setAddresses(row, addresses)
    started.peers.update(node, { offered: null })
    this.changed()
    // A pairback waiting on this computer's dial back goes on now.
    if (!started.sessions.online(node))
      void this.helper?.dial(row.endpoint, row.localId).catch(() => undefined)
  }

  /**
   * The owner's addresses for a pairing, whole (`peer.addresses.set`): the helper stores them, adds an `owner`
   * approval for each and drops the approvals of those no longer listed. A row added over SSH keeps its SSH route.
   */
  private async setAddresses(row: EnginePeerRow, addresses: string[]): Promise<void> {
    const started = this.require()
    // The owner changed how it is reached: a parked SSH login may be tried again.
    started.pairing.unpark(row.localId)
    if (addresses.length > engineLimits().maxManualAddresses)
      throw new NetError('bad_request', 'Remove an address first.', {
        details: { reason: 'too_many' }
      })
    const helper = this.helper
    if (!helper) throw new NetError('peer_offline', 'Turn networking on first.')
    const set = () => helper.request('peer.addresses.set', { identity: row.endpoint, routes: ownerRoutes(row, addresses) })
    try {
      await set().catch(async (error) => {
        // It was only let in here until now, so the helper has nothing to dial it by. The account's link to a computer
        // never gets a record of its own: that would outlive the link.
        if (helperCode(error) !== 'no_peer' || row.computerBinding) throw error
        await helper.request('peer.add', { identity: row.endpoint, name: row.name, routes: [] })
        await set()
      })
    } catch (error) {
      throw addressError(error)
    }
    started.peers.setAddresses(row.localId, addresses)
    this.changed()
  }

  /**
   * The devices asking in on an open invitation and not answered yet, by name and ids only: the desktop decides from
   * these, once per request across its windows, which ones get a notification (none for one a dialog shows).
   */
  inviteAsks(): Array<{ invitation: string; request: string; name: string }> {
    const pairing = this.started?.pairing
    if (!pairing) return []
    const open = new Set(pairing.invites().map((item) => item.invitation))
    return pairing
      .pendingApprovals()
      .filter((item) => open.has(item.invitation) && item.decision !== 'allowed')
      .map((item) => ({ invitation: item.invitation, request: item.request, name: item.name }))
  }

  /** Pairing and removal for this run of the engine (§5). */
  pairing(): EnginePairing {
    return this.require().pairing
  }

  /** Asking for, and answering, the other direction of a one-way pairing (§7). */
  access(): EngineAccess {
    return this.require().access
  }

  /**
   * A row took a grant: the ways kept for the device go on it, and the role `owner` a shared Allow gave it goes.
   */
  private granted(node: NodeId): void {
    this.deviceWays.granted(node)
    if (this.helper) void this.dropOwnerRoles(this.helper)
  }

  /** Every grant with a row here loses the role `owner`; one whose row is still to be written keeps it until then. */
  private async dropOwnerRoles(helper: EngineHelper): Promise<void> {
    const peers = this.require().peers
    await dropOwnerRoles(helper, (identity, grant) => peers.holdsGrant(grant, identity)).catch((error) =>
      console.warn('[netEngine] a device keeps the owner role until networking starts again', helperCode(error))
    )
  }

  /** The owner picked this device's bots here: a phone is from then on known to be one (`EnginePeerRow.botsPicked`). */
  botsPickedFor(node: NodeId): void {
    const peers = this.started?.peers
    const row = peers?.serving(node)
    if (row?.deviceKind === 'phone' && !row.botsPicked) peers!.update(node, { botsPicked: true })
  }

  /**
   * The pairings as stored, the engine on or off: which device a pairing is with, and that it is paired, does not change
   * with the switch. Undefined while networking's storage is not open; it is never opened for this.
   */
  private storedPairings(): DeviceRegistry | undefined {
    if (this.started) return this.started.peers
    const db = this.options.net.openedRuntime?.()?.db
    return db && this.registry(db)
  }

  deviceKey(node: NodeId): string {
    return this.storedPairings()?.deviceKey(node) ?? node
  }

  /** Every pairing that serves, or would with the engine on; undefined when that can't be read. */
  paired(): NodeId[] | undefined {
    try {
      return this.storedPairings()?.all().filter((row) => isServingState(row.state)).map((row) => row.localId)
    } catch {
      return undefined
    }
  }

  /** Every pairing with the device `key` names, a blocked one too, the newest first. */
  devicePairings(key: string): Array<{ node: NodeId; blocked: boolean }> {
    const policy = (this.started?.rt ?? this.options.net.openedRuntime?.())?.policy
    return (this.storedPairings()?.pairings(key) ?? []).map((node) => ({ node, blocked: policy!.isBlocked(node) }))
  }

  /** Whether `node` is a phone, as its account or its own hello says. */
  isPhone(node: NodeId): boolean {
    return this.started?.peers.serving(node)?.deviceKind === 'phone'
  }

  /** Whether `node` is a phone whose bots the owner picked here (`botsPickedFor`). */
  phoneBotsPicked(node: NodeId): boolean {
    const row = this.started?.peers.serving(node)
    return row?.deviceKind === 'phone' && row.botsPicked === true
  }

  /**
   * A helper that has never saved its routes listens as its command line says and, on every interface, offers every
   * address it has, tailnet ones too, whatever Reach shows. When it offers one whose switch is off, what Reach shows
   * is saved (`routes.config`), so invitations offer only routes whose switch is on.
   */
  private async keepShownReach(helper: EngineHelper): Promise<void> {
    const reach = readReach(helper.info.routes_config, helper.info)
    const offered = strings(helper.info.routes)
    const switchedOff = offered.some((route) => {
      const parsed = parseRoute(route)
      if (!parsed || parsed.kind !== 'tcp') return false
      const cls = routeClass(parsed)
      return (
        (cls === 'tailnet' && !reach.tailnet) ||
        (cls === 'lan' && !reach.lan) ||
        (cls === 'public' && !reach.public.includes(parsed.canonical))
      )
    })
    if (!switchedOff) return
    const answer = await helper.request('routes.config', {
      lan: reach.lan,
      tailnet: reach.tailnet,
      public: reach.public,
      tunnels: reach.tunnels
    })
    if (answer.config && typeof answer.config === 'object') helper.info.routes_config = answer.config
    if (Array.isArray(answer.routes)) helper.info.routes = strings(answer.routes)
    this.changed()
    if (answer.restart_needed === true) await this.restartHelper()
  }

  /** Retry on a device's row: its ceremony or removal goes on, and it is dialled. */
  async retry(node: NodeId): Promise<void> {
    const started = this.require()
    const row = started.peers.get(node)
    if (!row || row.state === 'removed') throw new NetError('bad_request', 'Unknown device.')
    if (row.state === 'removing') return started.pairing.remove(node)
    if (row.state === 'key_replaced')
      throw new NetError('bad_request', 'Pair it again: this computer has a new network key.', {
        details: { reason: 'key_replaced' }
      })
    // The owner's Retry is what a parked SSH login waits for (§1.4).
    started.pairing.unpark(node)
    if (row.state === 'ssh_requested') {
      await this.sshAdd().prepare(row)
      return
    }
    if (row.link?.pending && started.pairing.linkUnfinished(node)) {
      await started.pairing.retryLink(node)
      return
    }
    if (row.state !== 'connected' && row.state !== 'awaiting_pairback')
      await started.pairing.advance(node)
    // A computer only let in is dialled by nothing here: it connects when it uses this one.
    if (row.deviceKind || row.ways === 'in') return
    // Check again on a pairing cut off for its version: the helper's own dial, at once, even while a session from
    // before the refusal is still up (and with no connection the other computer dialled standing in for it).
    if (this.cutOff(node) && this.helper && row.state !== 'consented') {
      await this.helper.request('dial', { identity: row.endpoint }).catch(() => undefined)
      this.rereadRefusals()
      return
    }
    if (!started.sessions.online(node) && this.helper && row.state !== 'consented') {
      // Also Check again on a device cut off for its version: a dial refused for version records the refusal (it
      // raises no event), one that agrees a version clears it.
      await this.helper.dial(row.endpoint, row.localId).catch(() => undefined)
      this.rereadRefusals()
    }
  }

  /**
   * The pairings the other side ended, and those asked for here that never came about, until the owner read it: newest
   * first. A device asked again after it ended its pairing says only what became of that.
   */
  private endedPairings(): NetEngineEnded[] {
    const unpaired = this.started?.pairing.unpaired() ?? []
    return (this.started?.peers.all() ?? [])
      .flatMap((row): NetEngineEnded[] =>
        isEnded(row) && !row.ended!.dismissed && !unpaired.some((item) => item.node === row.localId)
          ? [{ node: row.localId, name: row.name, at: row.ended!.at, why: row.ended!.why }]
          : []
      )
      .concat(unpaired)
      .map((item) => ({ ...item, name: this.options.nickname?.(item.node as NodeId) ?? item.name }))
      .sort((a, b) => b.at - a.at)
  }

  /** The owner read why `node` left the list: it is said no more. What was kept for it stays. */
  dismissEnded(node: NodeId): void {
    const { peers, pairing } = this.require()
    pairing.dismissUnpaired(node)
    const row = peers.get(node)
    if (row && isEnded(row) && !row.ended!.dismissed) peers.update(node, { ended: { ...row.ended!, dismissed: true } })
    this.changed()
  }

  /** The owner read that `node` may do less here than before it was paired again: it is said no more. */
  dismissAccessNotice(node: NodeId): void {
    const { peers } = this.require()
    if (!peers.get(node)?.hadAccess) return
    peers.update(node, { hadAccess: null })
    this.changed()
  }

  /**
   * Remove: this computer and the device use each other no more, whichever way it was added. One paired before this
   * networking is revoked there. `ask` is called right before the device is served nothing more, and can refuse.
   */
  async removeDevice(node: NodeId, ask?: () => void): Promise<void> {
    if (this.isEngine(node)) return this.require().pairing.remove(node, ask)
    ask?.()
    await this.options.net.request('bridge.revoke', { node })
  }

  /** Its owner paired with `node` by hand: no block stays, nor one kept for when Mousse ID lists that computer again. */
  private unblock(node: NodeId): void {
    const started = this.started
    started?.peers.dropKeptAccess(node)
    if (!started?.rt.policy.isBlocked(node)) return
    started.rt.policy.set(node, { blocked: false })
  }

  /** `approval` with what its device may do here already, which an Allow keeps. */
  private withAccess(approval: NetEngineInviteApproval): NetEngineInviteApproval {
    const peers = this.started?.peers
    const node = approval.identity && peers?.earlierAccess(approval.identity)
    const access = node && peers?.savedAccess(node)
    return access ? { ...approval, access } : approval
  }

  private devices(): NetEngineDevice[] {
    const started = this.started
    if (!started) return []
    const now = Date.now()
    const stuckMs = engineLimits().rowStuckMs
    const seen = new Set<string>()
    // How long a condition of a row has held, from when the status first saw it.
    const held = (key: string, holds: boolean): number => {
      if (!holds) return 0
      seen.add(key)
      let at = this.since.get(key)
      if (at === undefined) this.since.set(key, (at = now))
      return now - at
    }
    const rows = started.peers.all()
    // A pairing made with this computer's old key stays until removed, unless that computer was paired again.
    const pairedAgain = new Set(rows.filter((row) => isServingState(row.state)).map((row) => row.endpoint))
    const shared = new Set(this.computerConflicts().flatMap(c => [c.holder, c.refused]))
    const devices = rows
      // A replaced row is on its way out (`replace`): its newer pairing is the one shown.
      .filter(
        (row) =>
          row.state !== 'removed' &&
          row.state !== 'replaced' &&
          !isEnded(row) &&
          !(row.state === 'key_replaced' && pairedAgain.has(row.endpoint))
      )
      .map((row): NetEngineDevice => {
        const node = row.localId
        const online = started.sessions.online(node)
        const serving = started.sessions.serving(node)
        // A row added over SSH runs one way only (1b §3.6): A uses B, so A's direction is its client and B's is
        // A's client here.
        // A pairing made one way has the direction its row keeps.
        const ssh = row.source === 'ssh'
        const direction = directionOf(row)
        // An SSH add whose answer was lost: only a person, or the next start, asks again.
        const sshOpen = row.state === 'ssh_requested' && !this.sshFlow?.preparing(node)
        // One it says it doesn't use this computer in now asks for nothing: only this computer's own use counts.
        const up =
          direction === 'out' || (row.inUnused && !direction) ? online : direction === 'in' ? serving : online && serving
        // Connected only with both directions up: this computer's client to it, and its client here.
        const state =
          row.state === 'removing'
            ? 'removing'
            : row.state === 'key_replaced'
              ? 'offline'
              : sshOpen
              ? 'finishing'
              : ssh && row.state !== 'connected'
              ? 'connecting'
              : row.state !== 'connected'
                // One that refused this computer finishes nothing: it is paired again, or removed.
                ? row.notAccepted && row.state !== 'consented'
                  ? 'offline'
                  : 'finishing'
                : up
                  ? 'connected'
                  : online || serving
                    ? 'connecting'
                    : 'offline'
        // A Send link join waiting for its code is a person's wait, not a stuck pairing.
        const stuck =
          held(`${node} finishing`, state === 'finishing' && !started.pairing.linkJoining(node)) >=
          stuckMs
        // One direction down for the bound while the other works.
        const paired = row.state === 'connected' && !direction
        const outDown = held(`${node} out`, paired && !online) >= stuckMs
        const inDown = held(`${node} in`, paired && !serving && !row.inUnused) >= stuckMs
        const unreachable = outDown && serving ? 'out' : inDown && online ? 'in' : undefined
        // The class of the route its connection came up on (§7 `conn.up.route`), this computer's dial first; a
        // relay connection names its relay, a Direct QUIC path reads as QUIC.
        const inUse = started.sessions.inUse(node, row.deviceKind ? 'inbound' : undefined)
        const connectedOn = inUse?.route
        const route = deviceRoute(connectedOn)
        // How that connection carries its bytes, who dialled it, its round trip, and while it is relayed and this
        // computer's own, why it has not moved to a direct path (`path.direct`).
        const transport = transportOf(connectedOn)
        const dialledThere = !!inUse && (inUse.direction === 'inbound' || !!inUse.reversed)
        const conn = inUse ? Number(inUse.id) : Number.NaN
        const rttMs =
          Number.isSafeInteger(conn) && this.helper?.ready() ? this.direct.rtt(conn) : undefined
        // Only what was said about the relayed connection in use: a result about an earlier one is not about now.
        const directMisses =
          route === 'relay' && !dialledThere && Number.isSafeInteger(conn) ? this.direct.missesOf(row.endpoint, conn) : []
        const routeAddress = connectedOn && 'address' in connectedOn ? connectedOn.address : undefined
        const viaDestination = connectedOn?.kind === 'relay' ? connectedOn.destination : undefined
        const viaKind = viaDestination && connectedOn?.kind === 'relay' ? (connectedOn.relayKind ?? 'other') : undefined
        // A Mousse relay comes as its opaque key: it has no address to show.
        const via = viaDestination && viaKind !== 'mousse' ? relayText(viaDestination) : undefined
        const relay = this.relayView
          ? deviceRelay(this.relayView, row.endpoint, now, this.dismissed(), engineLimits().relayOffersShown, {
              // Its relays turned off, or one being allowed without asking: not asked about. Tried and still waiting: asked about.
              skip: (destination) => !!row.waysOff?.relay || this.autoAllowed.get(dismissKey(row.endpoint, destination)) === 'pending'
            })
          : undefined
        const waysOff = this.deviceWays.off(row)
        const sshRoute = !!row.ssh && !row.ssh.removed && !waysOff.includes('ssh')
        const other = started.access.other(row)
        // The ticket's approved hints beyond the same network (LAN ones are found automatically anyway).
        const approvedAddresses = (row.approved ?? []).filter((address) => {
          const parsed = parseRoute(address)
          const cls = parsed && routeClass(parsed)
          return !!cls && cls !== 'forbidden' && cls !== 'lan' && !row.addresses?.includes(address)
        })
        const listsError = this.options.bridge()?.lists.lastError(node)
        const identity = row.endpoint.toLowerCase()
        const refusal = this.refusals?.get(identity)
        const cutOff = needsUpdate(refusal, refusal !== undefined && this.told().get(identity) === refusal.since)
        const nickname = this.options.nickname?.(node)
        // How it may reach this computer: its grant's ways, apart from the routes this computer dials it on.
        const inbound = row.grant ? this.inbound(node, row.grant) : undefined
        return {
          node,
          deviceId: DeviceRegistry.deviceKey(row),
          ...(shared.has(node) ? { routePolicy: policyView(started.rt.policy.saved(node)) } : {}),
          name: nickname ?? row.name,
          ...(nickname && nickname !== row.name ? { realName: row.name } : {}),
          // None before it is known which computer it is (an add over SSH under way).
          shortId: /^[0-9a-f]+$/i.test(row.endpoint) ? shortDeviceId(row.endpoint) : '',
          ...(row.state === 'key_replaced' ? { keyReplaced: true } : {}),
          ...(row.hadAccess && accessLowered(row.hadAccess, started.rt.policy.saved(node)) ? { hadAccess: row.hadAccess } : {}),
          ...(started.pairing.accepted(node) && !row.ssh?.removed ? {} : { notAccepted: true }),
          ...(direction ? { direction } : {}),
          ...(direction === 'in' && (row.stoppedUsing || row.outEnded)
            ? { outEnded: row.stoppedUsing ? ('here' as const) : ('there' as const) }
            : {}),
          ...(row.inUnused && row.grant ? { inUnused: true as const } : {}),
          ...(waysOff.length ? { waysOff } : {}),
          state,
          online,
          ...(row.source === 'account' ? { fromAccount: true as const } : {}),
          ...(row.computerBinding ? { automaticComputer: true as const } : {}),
          ...(row.deviceKind
            ? { deviceKind: 'phone' as const, ...(row.invitation ? { phoneInvitation: row.invitation } : {}) }
            : {}),
          ...(stuck ? { stuck: true } : {}),
          ...(unreachable ? { unreachable } : {}),
          ...(started.pairing.certificateWindow(node) ? { certificateWindow: true } : {}),
          ...(listsError ? { listsError } : {}),
          ...(this.accessSaid.has(node) ? { accessSaid: this.accessSaid.get(node) } : {}),
          ...(started.pairing.sshParked(node) ? { sshParked: started.pairing.sshParked(node) } : {}),
          ...(row.addresses?.length ? { addresses: row.addresses } : {}),
          ...(approvedAddresses.length ? { approvedAddresses } : {}),
          ...(sshRoute && (row.ssh?.target || row.ssh?.host)
            ? { ssh: row.ssh.target || (row.ssh.user ? `${row.ssh.user}@${row.ssh.host}` : row.ssh.host!) }
            : {}),
          ...(sshRoute && row.ssh?.routeId ? { sshRoute: `ssh://mousse-${row.ssh.routeId}` } : {}),
          ...(route ? { route } : {}),
          ...(via ? { via } : {}),
          ...(viaKind ? { viaKind } : {}),
          ...(viaDestination ? { viaDestination } : {}),
          ...(transport ? { transport } : {}),
          ...(transport && dialledThere ? { dialledThere } : {}),
          ...(routeAddress && !dialledThere ? { routeAddress } : {}),
          ...(rttMs !== undefined ? { rttMs } : {}),
          ...(directMisses.length ? { directMisses } : {}),
          ...(row.offered?.length ? { offered: row.offered } : {}),
          ...(row.reach ? { reach: row.reach } : {}),
          ...(ssh ? { source: 'ssh' as const } : {}),
          ...(started.pairing.linkUnfinished(node) || sshOpen
            ? {
                unfinished: true,
                ...(started.pairing.linkValid(row, now) ? { linkValid: true } : {})
              }
            : {}),
          ...(relay ? { relay } : {}),
          ...(other ? { other } : {}),
          ...(cutOff ? { needsUpdate: cutOff } : {}),
          ...(inbound ? { inbound } : {})
        }
      })
    const eligible = new Set<NodeId>()
    if (this.helper?.ready()) {
      for (const device of devices) {
        const node = device.node as NodeId
        const row = started.peers.serving(node)
        if (!row || device.direction === 'in' || row.deviceKind || !started.pairing.accepted(node) ||
            started.rt.policy.get(node).blocked || this.cutOff(node)) continue
        eligible.add(node)
        const targets = this.routeTargets(device)
        const cached = this.routeChecks.get(node)
        const standby = isDirectClient(started.sessions.inUse(node))
        const activeKeys = activeRouteKeys(device, targets)
        const signature = JSON.stringify([standby, [...activeKeys].sort(), ...targets])
        if (!cached || cached.identity !== row.endpoint || cached.helper !== this.helper ||
            cached.signature !== signature || cached.until <= Date.now()) {
          const entry: RouteCheck = {
            identity: row.endpoint, helper: this.helper, signature, activeKeys,
            failures: cached?.helper === this.helper && cached.identity === row.endpoint ? cached.failures : 0,
            until: Infinity,
            view: {
              checks: [...targets].map(([key, target]) => {
                if (standby && target.way === 'relay') return { key, standby: true }
                if (activeKeys.has(key) && device.rttMs !== undefined) return { key, ms: Math.round(device.rttMs) }
                return { key }
              })
            }
          }
          this.routeChecks.set(node, entry)
          void this.checkRoutes(node, entry, targets)
        }
        const currentCheck = this.routeChecks.get(node)
        if (currentCheck) {
          for (const check of currentCheck.view.checks) {
            if (!currentCheck.activeKeys.has(check.key) || check.standby) continue
            if (device.rttMs !== undefined) check.ms = Math.round(device.rttMs)
            else delete check.ms
          }
        }
        device.routeChoice = currentCheck?.view
      }
    }
    for (const node of this.routeChecks.keys()) if (!eligible.has(node)) this.routeChecks.delete(node)
    for (const key of [...this.since.keys()]) if (!seen.has(key)) this.since.delete(key)
    // A pairing's relay info going stale shows then too.
    const stale = this.relayView ? nextStale(this.relayView, now) : undefined
    this.wakeWhenStuck(now, stuckMs, stale)
    return devices
  }

  /**
   * A condition that has not shown yet shows once it has held for the bound, and relay info once it goes stale
   * (`also`): the windows read again then.
   */
  private wakeWhenStuck(now: number, stuckMs: number, also?: number): void {
    const due = [...this.since.values()].map((at) => at + stuckMs).filter((at) => at > now)
    for (const check of this.routeChecks.values()) {
      if (Number.isFinite(check.until) && (check.failures || check.view.checks.some(result => result.busy)))
        due.push(Math.max(now, check.until))
    }
    if (also !== undefined && also > now) due.push(also)
    if (this.stuckTimer) clearTimeout(this.stuckTimer)
    this.stuckTimer = undefined
    if (!due.length || !this.started) return
    this.stuckTimer = setTimeout(
      () => {
        this.stuckTimer = undefined
        this.changed()
      },
      // A timer's longest wait is about 24 days; one due later is set again when it fires.
      Math.min(Math.min(...due) - now + 50, 2 ** 31 - 1)
    )
    this.stuckTimer.unref?.()
  }

  /**
   * Feeds what is known of each pairing now (`only`: of that one) into its status, through its transition; a pairing
   * that no longer serves has none. Runs after every change the service hears of and before `online` answers.
   */
  private syncStatuses(only?: NodeId): ComputerStatus | undefined {
    const started = this.started
    if (!started || started.ending) {
      this.statuses.clear()
      return undefined
    }
    let rows: EnginePeerRow[]
    try {
      if (only) {
        const row = started.peers.serving(only)
        if (!row) {
          this.statuses.remove(only)
          return undefined
        }
        rows = [row]
      } else {
        rows = started.peers.all().filter((row) => started.peers.serving(row.localId))
        const kept = new Set(rows.map((row) => row.localId))
        for (const node of this.statuses.all().keys()) if (!kept.has(node)) this.statuses.remove(node)
      }
    } catch {
      // The store closed (stopping): the stop clears every status.
      return this.statuses.get(only as NodeId)
    }
    let status: ComputerStatus | undefined
    for (const row of rows) {
      const node = row.localId
      const cutOff = this.cutOff(node)
      status = this.statuses.observe(
        node,
        {
          links: { out: started.sessions.outbound(node), in: started.sessions.serving(node) },
          facts: {
            // A computer only let in is not used from here, nor is A by B on a row added over SSH (1b §3.6): the
            // direction the Devices row reads.
            calls: directionOf(row) !== 'in',
            accepted: started.pairing.accepted(node) && !row.ssh?.removed,
            ...(cutOff ? { cutOff } : {})
          }
        },
        () => this.lastSeenOnDisk(started, node)
      )
    }
    return status
  }

  private lastSeenOnDisk(started: Started, node: NodeId): number | undefined {
    try {
      return this.presence(started).get(node)?.lastSeenAt
    } catch {
      return undefined
    }
  }

  /**
   * Rule 7 of the plan: the other computer's connection here came up while this computer cannot call it, so it is
   * back; this computer calls it now (over that connection when it carries calls both ways) instead of waiting out
   * the helper's wait between tries.
   */
  private callBackWhenIn(node: NodeId, status: ComputerStatus | undefined, before: ComputerStatus | undefined): void {
    if (!status?.links.in || before?.links.in || !status.facts.calls || status.links.out !== 'down') return
    // A computer cut off for its version is checked again only when asked (Check again); one that stopped accepting
    // this one may have let it in again, which a call finds out.
    if (status.kind !== 'connecting' && status.kind !== 'denied') return
    // A pairing still being made is moved by its own steps (a first connection confirms an SSH add, say).
    if (this.started?.peers.serving(node)?.state !== 'connected') return
    void this.dial(node).catch(() => undefined)
  }

  /**
   * The bridge's router, lists, bots and terminals hear a computer come and go exactly when its status enters or leaves
   * `online` (a client ready, a cut-off cleared) and leaves it (closed, cut off, removed, networking stopped).
   */
  private tellBridge(node: NodeId, status: ComputerStatus | undefined, before: ComputerStatus | undefined): void {
    const was = before?.kind === 'online'
    const is = status?.kind === 'online'
    if (was === is) return
    const bridge = this.options.bridge()
    if (!bridge) return
    if (is) bridge.peerOnline(node)
    else bridge.peerOffline(node)
  }

  /** Tells the windows to read the status again. */
  private changed(): void {
    try {
      this.syncStatuses()
    } catch {
      // Fed again on the next change.
    }
    try {
      // Each open access exchange says what this computer grants the other one now, when that changed.
      this.started?.access.refresh()
      this.deviceWays.settle()
    } catch {
      // Said again on the next change.
    }
    try {
      // The rows' conditions are timed from the change that began them.
      if (this.started) this.devices()
    } catch {
      // Stopping: its database closed already.
    }
    try {
      // A pairing added, renamed or removed: the editor aliases follow (only when the list itself changed).
      const computers = JSON.stringify(this.editorComputers())
      if (this.started && computers !== this.aliasedComputers) {
        this.aliasedComputers = computers
        this.options.net.engineComputersChanged()
      }
    } catch {
      // Read again on the next change.
    }
    try {
      this.options.onChanged?.()
    } catch {
      // A window that missed it reads again on focus.
    }
    // Off-LAN evidence may have changed (Plus connected or went away, a relay registered, a connection came up or
    // dropped): blocked links are checked again, within the monitor's spacing. The front does not report them twice.
    this.lanAccess.recheck()
  }

  /**
   * Starts when the switch is on: builds the net runtime (no transport starts, `net.status` stays off),
   * bootstraps this profile's author if it has none, renews its delegation and activates Bridge.
   */
  start(): Promise<void> {
    if (this.started) return Promise.resolve()
    this.starting ??= this.startNow().finally(() => (this.starting = undefined))
    return this.starting
  }

  private async startNow(): Promise<void> {
    if (!this.settings()?.enabled) return
    // The limits are read once, here; a variable with a bad value keeps its default and is said so.
    for (const problem of [
      ...engineLimitProblems(),
      ...insecureFileKeyProblems()
    ])
      console.warn(`network engine limit: ${problem}`)
    const { net } = this.options
    const rt = typeof net.ensureEngineRuntime === 'function' ? await net.ensureEngineRuntime() : net.runtime()
    // A key saved through the system keyring is read again: the keyring may have opened since this runtime began.
    if (rt.keys.state() === 'locked' && !rt.keys.protectedByPassphrase()) await rt.keys.unlock('').catch(() => undefined)
    if (!rt.identity.self()) await rt.identity.bootstrapAuthority(this.selfName())
    if (rt.identity.isKeeper()) this.renewOwn(rt)
    // The key can't be read here (the keyring is locked or out of reach): whose network this is is unknown, so the
    // engine waits for the key rather than calling the profile another computer's (`keyRetry`).
    else if (rt.keys.state() === 'locked')
      throw new NetError('keystore_locked', KEY_LOCKED_MESSAGE, { details: { reason: 'keystore_locked' } })
    // A profile that joined another computer's network cannot renew its own delegation: v1 renews it through
    // that computer, so the engine runs only while v1 is on (the switch turns it back on, in `enable`).
    else if (!net.v1On())
      throw new NetError('forbidden', NON_KEEPER_MESSAGE, { details: { reason: 'not_keeper' } })
    const peers = this.registry(rt.db)
    peers.policyMoved = () => rt.policy.reread()
    const revocations = new Map<NodeId, AbortController>()
    /**
     * A pairing's row while this run of the engine is on. A helper's pipe can close after the profile's database
     * did (the app stopping): then there is none.
     */
    const liveRow = (node: NodeId): EnginePeerRow | undefined => {
      if (this.started?.peers !== peers || this.started.ending) return undefined
      try {
        return peers.get(node)
      } catch {
        return undefined
      }
    }
    const mergeAccess = (from: readonly NodeId[], to: NodeId, blocks: readonly NodeId[] = []): void => {
      // Only what somebody chose narrows: a pairing with none saved has the default.
      const chosen = from.filter((node) => peers.hasAccess(node))
      const blocked = [...from, ...blocks].some((node) => rt.policy.isBlocked(node))
      if (!chosen.length) {
        if (blocked) rt.policy.set(to, { blocked })
        return
      }
      const common = commonAccess(chosen.map((node) => policyView(rt.policy.saved(node))))
      const access = { ...common, work: common.work === true, agentReach: common.agentReach ?? 'none' }
      const lost = [to, ...from].map((node) => peers.lostAccess(node)).find(Boolean)
      const had = lost ?? chosen.map((node) => peers.savedAccess(node)!).find((each) => accessLowered(each, access))
      rt.policy.set(to, { ...access, blocked })
      if (had && peers.get(to)) peers.update(to, { hadAccess: had })
    }
    const keepAccess = (from: NodeId, to: NodeId, byHand: boolean): void => {
      if (!byHand && peers.hasAccess(to)) mergeAccess([from, to], to)
      else peers.carryAccess(from, to, byHand)
    }
    const proof = this.options.computer
      ? helloProofPort({
          identity: this.options.computer,
          peers,
          endpoint: () => this.helperIdentity(),
          // Retired only when it is not connected now; a live one is the "two computers say they are" conflict.
          holder: {
            mayRetire: (holder) => !sessions.online(holder) && !sessions.serving(holder),
            carry: keepAccess,
            retired: (holder) => pairing.retiredOlder(holder)
          },
          changed: () => this.changed()
        })
      : undefined
    const sessions: EngineSessions = new EngineSessions({
      name: () => this.selfName(),
      host: {
        rpc: rt.rpc,
        get store() {
          return bridge().threads.store
        },
        blobs: rt.blobs,
        now: () => Date.now(),
        caller: (connection) => this.callerOf(connection),
        revoked: (caller) => {
          let controller = revocations.get(caller.node)
          if (!controller) revocations.set(caller.node, (controller = new AbortController()))
          return controller.signal
        },
        assertReadable: (stream, caller) => this.assertReadable(stream, caller),
        latestDeltas: (stream) => bridge().peers.latestDeltas(stream),
        canFetchBlob: (stream, blob, caller) => this.canFetchBlob(stream, blob, caller),
        heldReply: (caller, id) => bridge().heldReply(caller, id),
        botFile: (caller, request) => bridge().botFile(caller, request),
        artifacts: {
          acceptBlob: (...args) => bridge().artifacts.acceptBlob(...args),
          blobCommitted: (...args) => bridge().artifacts.blobCommitted(...args),
          append: (...args) => bridge().artifacts.append(...args)
        },
        name: () => this.selfName(),
        stagedWrite: (caller, request, events) => bridge().stagedWrite(caller, request, events),
        pairback: (caller, request) => pairing.pairback(caller, request),
        tunnel: (connection, stream) => editor.accept(connection, stream),
        // Bot streams and bot calls ride on the bot labels alone (`mousse.botsub`, `mousse.botrpc`), and a bot's
        // browser view on its own (`mousse.botview`), served by the Bridge under the bot level and the bot's Devices.
        botStream: (stream) => isBotStreamKind(bridge().threads.privateAccess(stream)?.kind),
        callMethod: (id, caller) => rt.rpc.methodOf(id, caller),
        botview: (connection, stream) => {
          const views = this.options.bridge()?.botViews
          if (!views) return stream.reset('not_supported')
          views.accept(this.callerOf(connection).node, stream)
        },
        // A thread's browser view rides the thread's own lane: a `mousse.rpc` stream whose first message is its watch.
        threadview: (caller, channel) => bridge().threadViews.attach({ node: caller.node, caller }, channel),
        calledBy: (caller, name, features, deviceKind, about) => {
          const knownPhone = this.isPhone(caller.node)
          pairing.heard(caller.node, features, deviceKind)
          pairing.named(caller.node, name)
          // What it runs, as it says each time it connects: a phone or a one-way pairing is never asked (`net.info`).
          // Kept while it last said them, so a failed `net.info` there leaves what it said (`askPeerInfo`).
          if (about) this.helloSaid.add(caller.node)
          else this.helloSaid.delete(caller.node)
          if (about)
            this.notePeer((presence) => {
              const before = presence.get(caller.node)
              presence.said(caller.node, about)
              if (before?.version !== about.version || before.platform !== (about.platform ?? before.platform)) this.changed()
            })
          if (deviceKind === 'phone' && !knownPhone) this.options.bridge()?.peers.changed()
        },
        isPhone: (caller) => this.isPhone(caller.node),
        proof,
        features: () => [...access.features(), ACCESS_CHANGES_FEATURE],
        access: {
          open: (caller, connection, channel) => access.opened(caller.node, connection, channel),
          message: (caller, channel, header) => access.receive(caller.node, header, channel)
        }
      },
      client: {
        get store() {
          return bridge().threads.store
        },
        verify: (stream, _record, _snapshot, client) => this.verifyIngest(stream, client),
        features: () => access.features(),
        // Said in each hello, so the other computer knows what this one runs even when it never asks (`net.info`).
        about: () => ({ version: mousseVersion(), platform: process.platform, arch: process.arch }),
        proof
      },
      hooks: {
        // The bridge hears of the computer coming and going from its status (`tellBridge`), not from here.
        onClientReady: (node) => {
          void this.askPeerInfo(node)
          pairing.clientReady(node)
          access.ensure(node)
          void this.accessThere(node)
          // A: its first live connection to B confirms an SSH add (1b §3.4 step 6).
          // Stopping: the store is closed, and nothing is written.
          const row = liveRow(node)
          const path = sessions.inUse(node)
          if (row && path?.reversed && this.helper?.ready() &&
              (!isDirectClient(path) || this.routeChecks.get(node)?.view.preferred) &&
              row.ways !== 'in' && !row.deviceKind && !rt.policy.get(node).blocked && pairing.accepted(node) && !this.cutOff(node)) {
            void this.helper.dial(row.endpoint, node, 'automatic').catch(() => undefined)
          }
          if (row?.source === 'ssh' && row.state === 'ssh_granted') this.sshAdd().connected(row)
          this.changed()
        },
        onClientClosed: (node) => {
          this.notePeer((presence) => presence.seen(node))
          this.changed()
        },
        onServingChanged: (node) => {
          // A pairing that can no longer reach this computer keeps no editor tunnel here.
          editor.reconcile()
          // Nor a bot's browser tab it took over: the bot has it back at once.
          releaseUnservedViews(node, sessions.serving(node), this.options.bridge())
          // B: A's first live inbound with the row's grant connects it ("Added over SSH from <A>").
          const row = liveRow(node)
          if (
            row?.source === 'ssh' &&
            row.state === 'ssh_granted' &&
            !row.ssh?.routeId &&
            !!row.grant &&
            sessions.serving(node, row.grant)
          )
            peers.advance(node, ['ssh_granted'], { state: 'connected' })
          this.changed()
        },
        // This computer's own connection is saying hello, or one closed: its status follows at once.
        onOutboundChanged: (node) => void this.syncStatuses(node),
        onPairingPathReady: (connection) => {
          const route = connection.route
          console.info('[netEngine] route in use', connection.peer, route?.kind ?? 'unknown', route?.class ?? 'unknown')
          // The access exchange follows the client to the path it uses now.
          access.ensure(connection.peer)
          // The row names the route in use, which may have changed (to the same network, say).
          this.changed()
        },
        // A shared transport retires once, after all pairing-specific exchanges have moved.
        onPathInUse: (connection) => {
          const conn = Number(connection.id)
          if (!Number.isSafeInteger(conn) || !this.helper || connection.reversed) return
          void this.helper.request('path.reopened', { conn }).catch(() => {
            // `not_renewed`: it was current already (the first path); `no_conn`: it is gone.
          })
        }
      }
    })
    const bridge = (): BridgeProfileService => {
      const service = this.options.bridge()
      if (!service) throw new NetError('disabled')
      return service
    }
    const rights: EngineEditorRights = {
      on: () => this.started?.rt === rt,
      row: (node) => peers.serving(node),
      blocked: (node) => rt.policy.get(node).blocked,
      connected: (node) => sessions.serving(node),
      workOnThreads: () => net.nodePolicyConfig().workOnThreads !== false,
      editor: (node) => rt.policy.get(node).editor,
      terminal: (node) => {
        const policy = rt.policy.get(node)
        return policy.work && policy.terminal
      }
    }
    const editor = new EngineEditor({
      rt,
      directory: this.directory,
      rights,
      devices: () =>
        peers
          .all()
          .map((row) => row.localId)
          .filter((node) => engineEditorRefusal(rights, node) === undefined),
      saysLoopback: (node) => sessions.says(node, LOOPBACK_TUNNEL_FEATURE) === true,
      useSystemSsh: () => net.editorUsesSystemSsh(),
      onFirstOpen: (node) => net.editorFirstOpened(node),
      ...(this.editorTest ? { test: this.editorTest } : {})
    })
    const pairing: EnginePairing = new EnginePairing({
      peers,
      sessions,
      helper: () => this.helper,
      teardown: (node) => this.teardown(node),
      endServing: (node) => this.endInbound(node),
      stopServing: (node) => this.stopServing(node),
      told: (node, ended) => access.told(node, ended),
      // The access the owner picked in Allow, saved under the id its row takes before its grant exists.
      applyAccess: (node, access: AccessPresetFields) => {
        rt.policy.set(node, access)
      },
      keepAccess,
      levelSaved: (node) => rt.policy.list().some((policy) => policy.node === node),
      // A Mousse ID computer is the account's too, but Remove keeps it out here (`keptOut`).
      fromAccount: (row) => row.source === 'account' && !row.computerBinding,
      unblock: (node) => this.unblock(node),
      // A row that became a Plus computer's: its managed relay may now be allowed without asking.
      grantsReconciled: () => this.autoAllowRelays(),
      automaticComputers: () => this.automaticComputers(),
      copyAccess: (from, to) => {
        const saved = rt.policy.list().find((policy) => policy.node === from)
        // A pairing blocked here keeps its settings with its block; only its own switch changes them.
        if (saved && !rt.policy.saved(to).blocked)
          rt.policy.set(to, {
            work: saved.work,
            terminal: saved.terminal,
            editor: saved.editor,
            maxPermissionMode: saved.maxPermissionMode,
            agentReach: saved.agentReach,
            // Blocked while it waited: the pairing it joins is, with those settings.
            ...(saved.blocked ? { blocked: true } : {})
          })
      },
      mergeAccess,
      accessNow: (node) => rt.policy.get(node),
      granted: (node) => this.granted(node),
      changed: () => this.changed(),
      crashAt: (step) => !!this.pairingCrash?.(step),
      sshRequest: (receipt) => this.sshHost?.requests.get(receipt)?.state,
      // A removal of a computer and its SSH prepares here take one lock: neither undoes the other (§3.6).
      exclusive: (endpoint, work) =>
        this.sshHost && endpoint ? this.sshHost.locked(endpoint, work) : work(),
      ownerRemoved: (row) => {
        // Another pairing with the device, a blocked one too, keeps its choice of bots.
        const key = DeviceRegistry.deviceKey(row)
        if (!peers.pairings(key).some((node) => node !== row.localId)) this.options.botDeviceAccess?.forgetDevice(key)
      },
      removed: async (row) => {
        const host = this.sshHost
        const helper = this.helper
        if (!host || !helper || !row.endpoint) return
        await removeRequestsOf(host.requests, row.endpoint, host.selector(), {
          list: async () => {
            const listed = await helper.request('grants.list')
            return (Array.isArray(listed.grants) ? listed.grants : []).map(
              (grant: Record<string, unknown>) => ({
                grant: String(grant.grant),
                identity: String(grant.identity),
                ...(typeof grant.receipt === 'string' ? { receipt: grant.receipt } : {})
              })
            )
          },
          remove: async (grant) => {
            await helper.request('grant.remove', { grant: Number(grant) })
          }
        })
      }
    })
    // Phones on the Plus account: Allow saves the level picked, as an invitation's does, and writes the row at once.
    this.plus.account.connect({
      saveLevel: (identity, access, elsewhere) => {
        const node = peers.pendingAccess(accountReservation(identity))
        if (elsewhere && rt.policy.saved(node).blocked) return
        rt.policy.set(node, { ...access, blocked: false })
      },
      reset: (identity) => {
        peers.dropAccountReservation(accountReservation(identity))
        const row = peers.byEndpoint(identity)
        if (row && (row.source === 'account' || row.accountGrant === ACCOUNT_PHONE)) {
          this.teardown(row.localId)
          peers.prune(row.localId)
        }
      },
      paired: (identity) => {
        const row = peers.byEndpoint(identity)
        return !!row && !row.deviceKind && row.source !== 'account'
      },
      // What the account's other computers and phones call this one (`account.label`, account trust §16).
      label: () => this.selfName(),
      computerLabels: (labels) => {
        let updated = false
        for (const { identity, label } of labels) {
          const row = peers.byEndpoint(identity)
          if (row && row.source === 'account' && row.name !== label) {
            peers.update(row.localId, { name: label })
            updated = true
          }
        }
        if (updated) this.changed()
      }
    })
    const access: EngineAccess = new EngineAccess({
      peers,
      sessions,
      helper: () => this.helper,
      callerSays: (node, feature) => pairing.callerSays(node, feature),
      applyAccess: (node, fields) => {
        if (peers.get(node)?.hadAccess) peers.update(node, { hadAccess: null })
        rt.policy.set(node, fields)
      },
      granted: (node) => this.granted(node),
      // Over the other computer's own connection: this computer holds no address of it.
      dial: async (node) => {
        const row = peers.serving(node)
        const helper = this.helper
        if (!row || row.computerBinding || !helper) return
        // The helper knows it only as a device let in here: from now on this computer looks for it too.
        await helper.request('peer.add', { identity: row.endpoint, name: row.name, routes: [] })
        if (!sessions.online(node)) await helper.dial(row.endpoint, row.localId)
      },
      served: async (node) => {
        const row = peers.serving(node)
        return !!row && !!this.helper && (await this.helper.served(row.endpoint, row.localId))
      },
      release: (node) => {
        const row = peers.serving(node)
        if (row) this.helper?.dropCallBack(row.endpoint)
        sessions.closeClients(node, 'peer_forgotten')
      },
      changedThere: (node) => {
        this.accessSaid.set(node, (this.accessSaid.get(node) ?? 0) + 1)
        void this.accessThere(node).then((there) => {
          // Turned off and on there, the connection stayed up: nothing else says that its threads can be read again.
          if (there.state === 'known' && !there.access.blocked && this.started?.sessions === sessions)
            this.options.bridge()?.peerServes(node)
        })
        this.changed()
      },
      endedThere: (node) => pairing.endedThere(node),
      removedThere: (node, after) => pairing.endedByOther(node, 'removed_there', after),
      checkpoint: (step) => pairing.checkpoint(step),
      changed: () => this.changed()
    })
    const timer = setInterval(() => {
      try {
        this.renew()
      } catch {
        // Tried again on the next tick; the host keeps serving on its current delegation until it lapses.
      }
    }, engineLimits().renewIntervalMs)
    timer.unref?.()
    // A block, a device's editor switch, the work switch: tunnels without the right end at once.
    const release = [
      rt.policy.onChange(({ node }) => {
        editor.reconcile()
        this.tellAccess(node)
        this.changed()
      }),
      this.options.botDeviceAccess?.onChange(() => {
        this.tellAccess()
        this.changed()
      }) ?? (() => undefined),
      net.onWorkOnThreads((enabled, released) => {
        this.tellAccess()
        if (enabled) return
        editor.reconcile()
        // A computer reading a private stream here (its lists, a thread) hears at once that it was refused.
        for (const stream of released) sessions.fail(stream, 'forbidden')
      })
    ]
    this.started = { rt, peers, sessions, timer, revocations, pairing, access, editor, rights, release }
    try {
      this.options.botDeviceAccess?.migrateDeviceKeys()
    } catch {
      // An unwritable bot-access file must not stop networking.
    }
    // Drop late writes and tombstones after migrating the surviving bot preferences.
    peers.sweep()
    net.setEngineAuthorizer((method, caller, capability) =>
      this.authorizeEngine(method, caller, capability)
    )
    net.setEngineReach((node) => this.reachFor(node))
    net.setEngineEditor({
      owns: (node) => this.started?.editor === editor && !!peers.get(node),
      computers: () => (this.started?.editor === editor ? this.editorComputers() : []),
      // The computer's status decides, as for every call to it: connecting waits, offline, outdated or refusing fails
      // with that kind's words. The link it let through is the one the tunnel goes on.
      link: async (node, signal) => {
        if (this.started?.editor !== editor) throw new TunnelError('offline')
        await reachForEditor(this.gate(), node, signal)
        if (this.started?.editor !== editor || !peers.serving(node)) throw new TunnelError('offline')
        let client: ReturnType<typeof sessions.client>
        try {
          client = sessions.client(node)
        } catch {
          throw new TunnelError('offline')
        }
        return { tunnels: editor.tunnels, link: editor.clientLink(node, client) }
      }
    })
    bridge().activateBridge()
    // What was read before the pairings were known (bot reach, the device lists) is read again.
    bridge().peers.changed()
  }

  /** Renews this profile's own delegation when it is due (what the hourly timer runs). */
  renew(): void {
    const rt = this.require().rt
    if (rt.identity.isKeeper()) this.renewOwn(rt)
  }
  private renewOwn(rt: NetRuntime): void {
    const limits = engineLimits()
    const { issuedAt, expiresAt } = rt.identity.renewSelf(
      limits.renewDueWithinMs,
      limits.clockSkewMs
    )
    this.own = { issuedAt, expiresAt }
  }
  /**
   * Renews before serving or calling when the own delegation is due: the clock may have jumped (a computer that
   * slept for a week) since the hourly check, or gone back past the delegation's start. Reads only the window the
   * last renewal saw.
   */
  private renewIfDue(): void {
    const started = this.started
    if (!started || !started.rt.identity.isKeeper()) return
    const now = Date.now()
    const limits = engineLimits()
    if (
      this.own &&
      this.own.expiresAt - now > limits.renewDueWithinMs &&
      this.own.issuedAt <= now + limits.clockSkewMs
    )
      return
    try {
      this.renewOwn(started.rt)
    } catch {
      // Tried again on the next call or tick; what needs the delegation says so itself.
    }
  }

  /**
   * Starts the engine and then its helper process, which is started again whenever it exits until `stop`. A
   * failure marks only this profile: `helperStatus` says "Couldn't start".
   */
  async startHelper(): Promise<void> {
    this.clearKeyRetry()
    try {
      await this.start()
    } catch (error) {
      this.startFailed(error)
      throw error
    }
    if (!this.started) return
    this.keyRetries = 0
    this.problem = undefined
    this.supervisor ??= new HelperSupervisor({
      launch: () => (this.launcher ? this.launcher(this.helperEnvironment()) : this.launchBuilt()),
      use: (pipe, pid) => this.useHelper(pipe, pid),
      // An installed app runs only the helper it was packaged with (`launchBuilt` reads which).
      expectedBuild: () => (this.launcher ? undefined : this.packagedCommit),
      mismatch: () => {
        this.writeSettings(false)
        this.problem = HELPER_TEXT.mismatch
        void this.stop()
      },
      wrongProfile: () => this.setEndpointAside('wrong-profile'),
      identityLost: () => this.identityLost(),
      stopped: (text) => {
        this.problem = text
      },
      log: (message) => console.warn(message)
    })
    this.supervisor.onStatus(() => this.changed())
    this.supervisor.start()
  }

  /** A start failed (from the switch or `startHelper`): what the switch shows, and a later try when the key was locked. */
  private startFailed(error: unknown): void {
    const locked = error instanceof NetError && error.code === 'keystore_locked'
    this.problem = locked ? KEY_LOCKED_MESSAGE : startProblem(error)
    if (locked) {
      this.clearKeyRetry()
      this.retryForKey()
    }
  }

  /** The next try of a start that could not open the network key, while one waits. */
  private keyRetry?: ReturnType<typeof setTimeout>
  /** Tries in a row that could not open the key: each doubles the wait, up to `keyRetryMaxMs`. */
  private keyRetries = 0

  /**
   * The network key could not be opened (the keyring locked at login, or not answering yet): the start is tried
   * again, first after `keyRetryFirstMs`, then less often, until the key opens or the switch goes off. A window's
   * switch or the next daemon start tries at once as before.
   */
  private retryForKey(): void {
    const { keyRetryFirstMs, keyRetryMaxMs } = engineLimits()
    const wait = Math.min(keyRetryMaxMs, keyRetryFirstMs * 2 ** Math.min(this.keyRetries, 30))
    this.keyRetries++
    this.keyRetry = setTimeout(() => {
      this.keyRetry = undefined
      if (!this.settings()?.enabled || this.started) return
      this.startHelper()
        .then(() => this.changed())
        .catch(() => this.changed())
    }, wait)
    this.keyRetry.unref?.()
  }

  private clearKeyRetry(): void {
    if (this.keyRetry) clearTimeout(this.keyRetry)
    this.keyRetry = undefined
  }

  /** Where this profile's helper is, and what the switch shows. */
  helperStatus(): HelperStatus | { state: 'failed'; text: string } {
    const status = this.supervisor?.status()
    if (this.problem && (!status || status.state === 'off'))
      return { state: 'failed', text: this.problem }
    return status ?? { state: 'off' }
  }

  /** The app's view of the helper running now. */
  currentHelper(): EngineHelper | undefined {
    return this.helper
  }

  /** Starts this build's helper: `init` first when there is no endpoint, then `serve --app` (on `port`, if given). */
  async launchBuilt(options: { port?: number } = {}): Promise<LaunchedHelper> {
    const binary = findNetHelper()
    if (!binary) throw new HelperNotInBuild()
    this.packagedCommit = packagedBuild() ? packagedHelperCommit(binary) : undefined
    // A profile folder copied from another profile carries that profile's endpoint: it is set aside.
    const settings = this.settings()
    if (settings && settings.profile !== this.options.profileId) {
      this.setEndpointAside('copied')
      this.writeSettings(settings.enabled)
    }
    const insecure = insecureFileKey()
    const env = this.helperEnvironment()
    if (!existsSync(join(this.endpointPath, 'identity.json'))) {
      mkdirSync(this.directory, { recursive: true })
      // A replacement for a lost key keeps the owner's listener settings from the endpoint set aside.
      const recovery = this.recovery()
      // A replacement whose record can't be read: which folder holds those settings is unknown, so nothing starts.
      if (recovery?.state === 'replacing' && !recovery.aside) throw new HelperHalted(HELPER_TEXT.recoveryUnreadable)
      const settingsFrom =
        recovery?.state === 'replacing' && recovery.aside && existsSync(recovery.aside) ? recovery.aside : undefined
      await initEndpoint(
        binary,
        this.endpointPath,
        helperProfileId(this.options.profileId),
        insecure,
        settingsFrom,
        env
      )
    }
    return launchHelper(binary, this.endpointPath, insecure, options.port, env)
  }

  private writeSettings(enabled: boolean): void {
    mkdirSync(this.directory, { recursive: true })
    writeFileSync(
      this.settingsPath,
      JSON.stringify({ enabled, profile: this.options.profileId } satisfies EngineSettings)
    )
    try {
      this.onSwitched?.()
    } catch {
      // What reads the switch elsewhere catches up on its next change; the switch itself is saved.
    }
  }
  /** The switch was saved (on or off): the installation rewrites `endpoints.json`, which says it (Phase 1b §3.3). */
  onSwitched?: () => void

  /** The endpoint goes aside; the next start makes a new one, and its pairings show "Pair again". */
  private setEndpointAside(why: string): void {
    if (existsSync(this.endpointPath))
      renameSync(this.endpointPath, `${this.endpointPath}.${why}-${Date.now()}`)
  }

  async stop(): Promise<void> {
    this.clearKeyRetry()
    this.keyRetries = 0
    await this.starting?.catch(() => undefined)
    if (this.started) this.started.ending = true
    await this.cloudflare.useOrigin(undefined)
    // A's Add over SSH holds this run's store: the next start (after Start over, say) makes its own.
    this.sshFlow?.dispose()
    this.sshFlow = undefined
    const supervisor = this.supervisor
    this.supervisor = undefined
    await supervisor?.stop()
    const started = this.started
    if (!started) return
    this.started = undefined
    this.own = undefined
    started.pairing.stop()
    started.access.stop()
    for (const release of started.release.splice(0)) release()
    this.options.net.setEngineEditor(undefined)
    this.options.net.setEngineReach(undefined)
    // An ordinary end (a quit, a restart): editor servers keep running, as when an SSH server restarts.
    started.editor.tunnels.endAll('net_off', false)
    // Browser tabs of other computers' threads lose their proxies; a window asks for new ones when it needs them.
    started.editor.loopback.endAll('net_off')
    if (this.stuckTimer) clearTimeout(this.stuckTimer)
    this.stuckTimer = undefined
    this.since.clear()
    // Networking is off: no computer has a status (each is told so).
    this.statuses.clear()
    this.helper?.close()
    this.helper = undefined
    this.relayView = undefined
    // The owner's Not now answers are read from disk again on the next start, as after an app restart.
    this.relayDismissed = undefined
    this.dismissedUnreadable = false
    if (this.relayTimer) clearTimeout(this.relayTimer)
    this.relayTimer = undefined
    this.relayWanted.clear()
    this.dropRefusals()
    this.grantWays.reset()
    this.deviceWays.stop()
    this.lanAccess.reset()
    clearInterval(started.timer)
    this.options.net.setEngineAuthorizer(undefined)
    started.sessions.closeAll('stopped')
  }

  /** Start over: the engine stops and its folder goes aside with `net/` (its rows are in that `net.db`). */
  private async setAside(suffix: string): Promise<void> {
    await this.stop()
    const aside = `${this.directory}.${suffix}`
    if (!existsSync(this.directory)) return
    renameSync(this.directory, aside)
    // Start Over keeps the owner's saved listener settings (LAN, tailnet, port, tunnels), matching key replacement.
    if (!suffix.startsWith('start-over-')) return
    const routes = join(aside, 'endpoint', 'routes.json')
    if (!existsSync(routes)) return
    try {
      mkdirSync(this.endpointPath, { recursive: true })
      copyFileSync(routes, join(this.endpointPath, 'routes.json'))
    } catch {
      // Best effort: the set-aside folder still keeps the original routes.json.
    }
  }

  /**
   * Engine RPC authorization uses the caller's current grant. The app's allowlist and per-device policy narrow that
   * grant for the operation being requested.
   */
  authorizeEngine(method: RpcMethod, caller: EngineCaller, _capability: NodeCapability): void {
    const started = this.started
    if (!started) throw new NetError('forbidden')
    this.renewIfDue()
    const row = started.peers.serving(caller.node)
    if (!row || !row.grant) throw new NetError('revoked')
    if (row.grant !== caller.grant) throw new NetError('stale_generation')
    if (needsUpdate(this.refusals?.get(row.endpoint.toLowerCase()), false))
      throw new NetError('update_needed')
    if (!ENGINE_OWNER_METHODS.has(method.method)) throw new NetError('policy_denied')
    try {
      checkNodePolicy(method, caller.node, started.rt.policy, this.options.net.nodePolicyConfig())
    } catch (error) {
      if (error instanceof NetError && error.code === 'forbidden')
        throw new NetError('policy_denied', undefined, { details: error.details })
      throw error
    }
    // The editor rows answer as the editor tunnel would (§9.2); the ask to turn the editor on works while it is off.
    if (method.method.startsWith('routed.editor.')) {
      const why = engineEditorRefusal(started.rights, caller.node, caller.grant)
      if (why && !(why === 'editor_off' && method.method === 'routed.editor.ask')) {
        // In the words a routed refusal has (`FORBIDDEN_REASONS`); the editor switch has none of its own there.
        const reason = why === 'net_off' ? 'not_connected' : why === 'editor_off' ? undefined : why
        throw new NetError('policy_denied', undefined, reason ? { details: { reason } } : undefined)
      }
    }
  }

  /**
   * `bridge.policy` for an engine pairing: what it may do here, kept in the same table as v1 devices' and read on every
   * call, so a change applies at once and nothing of the connection is touched. A block alone also ends what this
   * computer runs for the device now. It saves the block alone: while it stands the level is the narrowest
   * (`levelNow`), and its end gives back every setting as it was. `check` runs right before the save and throws to
   * refuse it. `fromComputer`: another computer asked for the change, not this one's own window or command line. `also`:
   * the device's other pairings, which take the change in the same write.
   */
  async setPolicy(node: NodeId, change: NodePolicyChange, { check, fromComputer, also = [] }: { check?: () => void; fromComputer?: boolean; also?: readonly NodeId[] } = {}): Promise<{ policy: BridgeNodePolicy }> {
    const started = this.require()
    const { policy, db } = started.rt
    const nodes = [node, ...also]
    for (const each of nodes) {
      const row = started.peers.serving(each)
      if (!row) throw new NetError('bad_request', 'Unknown device.')
      // Only the local Devices window may grant privileges to an automatically linked computer.
      if (fromComputer && row.computerBinding) throw new NetError('forbidden')
      this.refuseCutOff(each)
    }
    check?.()
    const blocking = change.blocked === true ? nodes.filter((each) => !policy.isBlocked(each)) : []
    // Its access is chosen anew: what it had before is no news any more.
    const chosen = Object.keys(change).some((key) => key !== 'blocked')
    const [saved] = db.transaction(() =>
      nodes.map((each) => {
        if (chosen && started.peers.get(each)?.hadAccess) started.peers.update(each, { hadAccess: null })
        return policy.set(each, change)
      })
    )
    for (const each of blocking) this.stopServing(each)
    return { policy: policyView(saved!) }
  }

  /** Saves a pairing (the end of the ceremony in later slices; tests pair directly). */
  pair(row: Omit<EnginePeerRow, 'localId' | 'pairedAt' | 'ownEnrollment'> & { localId?: NodeId }): EnginePeerRow {
    const saved = this.require().peers.add({ ...row, pairedAt: Date.now() })
    // A connection the pairing brought up before it was recorded (a join's) attaches now.
    this.helper?.claim(saved.endpoint)
    return saved
  }

  /**
   * Runs this profile's connections through a helper over `pipe` (its stdio): every connection it reports up for a
   * pairing is attached, and every one closes when it exits. A helper started again replaces the last one.
   */
  async useHelper(pipe: AppPipe, pid?: number): Promise<EngineHelper> {
    const started = this.require()
    this.helper?.close()
    const helper = new EngineHelper(new AppChannel(pipe), {
      peers: {
        hasAlternates: identity => started.peers.all().filter(row => row.endpoint === identity && isServingState(row.state)).length > 1,
        byIdentity: (identity, grant, requested) => {
          const row = started.peers.connectionPeer(identity, grant, requested)
          // A device removed here that has not heard so: only this computer's own connection to it, to say so.
          const owed = row || grant !== undefined ? undefined : started.peers.toldNext(identity)
          if (owed) return { node: owed.localId, grant: '', endpoint: owed.endpoint }
          // A joiner's connection waits until `join` answered and `joined` is written (§5.1 step 4).
          if (!row || row.state === 'consented' || (grant !== undefined && grant !== row.grant)) return undefined
          // A computer only let in is not used from here: no client of it rides its connections.
          return {
            node: row.localId,
            grant: row.grant,
            endpoint: row.endpoint,
            ...(row.deviceKind || row.ways === 'in' ? { uses: false } : {})
          }
        }
      },
      attach: (connection) => this.attach(connection),
      name: () => this.selfName(),
      profile: () => helperProfileId(this.options.profileId)
    })
    this.helper = helper
    this.relayView = undefined
    this.relayWanted.clear()
    this.autoAllowed.clear()
    this.dropRefusals()
    this.grantWays.reset()
    this.lanAccess.reset()
    helper.onEvent((event) => {
      started.pairing.event(event)
      if (event.ev === 'account' || (event.ev === 'plus.link' && event.state === 'unlinked') ||
          (event.ev === 'approval.ended' && event.kind === 'account' && event.reason === 'allowed' && typeof event.by === 'string')) {
        void started.pairing.reconcileGrants(helper, true, event.ev === 'plus.link').catch(() => undefined)
      }
    })
    helper.onEvent((event) => this.relayEvent(helper, event))
    helper.onEvent((event) => {
      if (this.helper === helper && refusalMayChange(event)) this.rereadRefusals()
    })
    helper.onEvent((event) => {
      if (this.helper === helper) this.grantWays.heard(event)
    })
    helper.onEvent((event) => {
      if (this.helper !== helper) return
      this.direct.heard(event)
      if (event.ev === 'conn.down' && typeof event.conn === 'number') this.direct.closed(event.conn)
      // A relayed host's new reason shows on its row.
      if (event.ev === 'path.direct' || event.ev === 'net.changed') this.changed()
    })
    helper.onPaused(() => this.changed())
    helper.channel.onClose(() => {
      if (this.helper !== helper) return
      this.helper = undefined
      this.relayView = undefined
      this.direct.clear()
      this.dropRefusals()
      this.grantWays.reset()
      this.lanAccess.reset()
      started.pairing.helperGone()
      void this.cloudflare.useOrigin(undefined)
    })
    const told = this.selfName()
    // A replacement for a lost key: the old key's pairings are retired before the hello's recovery could resume them.
    const recovery = this.recovery()
    const replaced = this.replacedNow(recovery)
    if (replaced) this.retireOldKey(recovery.at)
    // The helper listens on loopback only: this service opens its LAN-facing sockets and mDNS (`front.ts`), before
    // anything reads its routes, and closes them when it exits. It follows the helper's events from before the hello,
    // so a plan that changes while the hello is on its way is applied after it, not lost.
    const front = this.frontFor(helper, pid)
    await helper.hello()
    await this.useFront(helper, front)
    if (this.helper !== helper) throw new NetError('peer_offline')
    if (replaced) this.keyReplaced(recovery)
    // Straight after the hello, before the helper reads as running, so no device is cut off by it.
    await this.dropOwnerRoles(helper)
    if (this.helper !== helper) throw new NetError('peer_offline')
    this.plus.attach(helper)
    this.toldName = told
    this.changed()
    // The helper's tombstones own removal: a route it removed is dropped from what this profile stores for the pairing,
    // also when a removal was cut off here between the helper's answer and this profile's write. Read before anything
    // sends the pairing's addresses back to it.
    if (this.helper === helper)
      await helper
        .request('approvals.list')
        .then((answer) => this.dropRemoved(answer))
        .catch(() => undefined)
    // A way being turned on or off when the helper stopped is finished.
    if (this.helper === helper) this.deviceWays.enforce()
    // Its relays, and what each pairing's relays need (Phase 3); a helper without them says so once.
    if (this.helper === helper) this.rereadRelays()
    // Which devices are cut off for their version, as this helper recorded them (kept across its restarts).
    if (this.helper === helper) this.rereadRefusals()
    // Which ways each device that uses this computer may reach it over.
    if (this.helper === helper) this.grantWays.reread()
    // A device refused coming in again within the helper's hour between notices raises no event: read on a timer too.
    if (this.helper === helper) this.tickRefusals(helper)
    if (this.helper === helper) await this.keepShownReach(helper).catch(() => undefined)
    if (this.helper === helper) {
      this.reachKept = helper
      void this.openToNetwork().catch(() => undefined)
    }
    // `managed_tunnel` in the helper's hello says its local origin for a managed tunnel runs now (false when the port
    // could not bind).
    if (this.helper === helper && helper.info.managed_tunnel === true &&
        typeof helper.info.ws_port === 'number' && helper.info.ws_port > 0 && helper.info.ws_port <= 65535) {
      void this.cloudflare.useOrigin({
        port: helper.info.ws_port,
        test: async (route) =>
          this.helper === helper && (await this.testRoute(route)).ok && this.helper === helper,
        advertise: async (route) => {
          if (this.helper !== helper) throw new NetError('peer_offline')
          const answer = await helper.request('routes.managed_tunnel', { route })
          if (this.helper !== helper) throw new NetError('peer_offline')
          helper.info.routes = strings(answer.routes)
          this.changed()
        }
      })
    }
    // Removals finish, ceremonies resume, owed rows are written and every pairing is dialled again.
    if (this.helper === helper) {
      void started.pairing.recover().catch(() => undefined)
      this.recoverSsh()
    }
    return helper
  }

  /**
   * True only when Mousse already reaches beyond the local network: a connection that succeeded to a public address,
   * whatever named it (a registered relay, or a live session's relay or route, its name resolved as the helper's
   * connection resolved it), connected Mousse Plus, or a Mousse relay. A name that resolves to a LAN, tailnet or
   * reserved address is no evidence, and no third-party probe is made.
   */
  /** How relay and route names are resolved for the LAN check (`createSystemLookup`); tests script it. */
  private readonly lookup: HostLookup = systemLookup

  private async hasOffLanReachability(lookup: HostLookup = this.lookup): Promise<boolean> {
    const evidence = this.offLanEvidence()
    // IP literals decide at once; names are resolved together.
    return evidence.reached || anyReachedPublicAddress(evidence.endpoints, lookup)
  }

  /**
   * The off-LAN evidence as it stands, read at once: already decided by connected Mousse Plus, a Mousse relay or a
   * public Direct QUIC path, or else the endpoints of the connections that succeeded, whose addresses decide.
   */
  private offLanEvidence(): { reached: true } | { reached: false; endpoints: string[] } {
    if (this.helper && this.plus.view().plus?.state === 'connected') return { reached: true }
    const endpoints = new Set<string>()
    for (const relay of this.relayView?.relays.values() ?? []) {
      if (relay.state === 'registered') endpoints.add(relay.endpoint)
    }
    const started = this.started
    for (const row of started?.peers.all() ?? []) {
      const route = started!.sessions.route(row.localId)
      if (!route) continue
      if (route.kind === 'quic') {
        if (route.class === 'public') return { reached: true }
        continue
      }
      if (route.relayKind === 'mousse' || route.destination?.startsWith('mousse-relay:')) return { reached: true }
      if (route.destination) endpoints.add(route.destination)
      if (route.address) endpoints.add(route.address)
    }
    return { reached: false, endpoints: [...endpoints].sort() }
  }


  /**
   * The LAN front of `helper` (`serve --front`): every socket its plan puts beyond loopback, and its mDNS, opened by
   * this service so the OS names Mousse, never `mousse-helper`. Closed when the helper's channel closes. A helper that
   * does not list `front` listens by itself, as before.
   */
  private frontFor(helper: EngineHelper, pid?: number): WorkerLanFront {
    const front = new WorkerLanFront({
      script: this.frontWorkerScript,
      pid,
      log: (line) => console.warn(line),
      onLanHealth: (blockedLinks) => {
        if (this.helper !== helper) return
        this.lanAccess.update(blockedLinks)
      },
      onFailure: () => helper.channel.close(),
      onBound: (answer, listenPort) => {
        if (this.helper !== helper) return
        if (Array.isArray(answer.routes)) helper.info.routes = strings(answer.routes)
        if (Array.isArray(answer.unbound)) helper.info.unbound = strings(answer.unbound)
        // A kept port another program held moved to a free one: the helper keeps it, and Reach shows it.
        const port = typeof answer.port === 'number' ? answer.port : listenPort
        if (port !== undefined) helper.info.port = port
        this.changed()
      }
    })
    front.watch(helper)
    helper.channel.onClose(() => {
      void front.close()
    })
    return front
  }

  private async useFront(helper: EngineHelper, front: WorkerLanFront): Promise<void> {
    const info = helper.has('front') ? readFront(helper.info.front) : undefined
    if (!info) {
      await front.close()
      return
    }
    // The previous worker must release its listeners before this helper can bind the same port.
    await this.activeFront?.close()
    if (this.helper !== helper) return
    this.activeFront = front
    await front.attach(helper, info)
  }

  private readonly routeChecks = new Map<NodeId, RouteCheck>()

  private routeTargets(device: NetEngineDevice): Map<string, RouteTarget> {
    const targets = new Map<string, RouteTarget>()
    targets.set('local', { way: 'lan' })
    for (const address of storedRoutes([...(device.addresses ?? []), ...(device.approvedAddresses ?? [])])) {
      // QUIC hole punching needs a relay rendezvous, not an address dial.
      if (address === QUIC_ROUTE) continue
      const parsed = parseRoute(address)
      const way = parsed && routeClass(parsed) === 'lan' ? 'lan' : 'direct'
      // The helper tries only an address's canonical form: a tunnel added by its https:// link is stored without its
      // port (wss://host/mousse-net/1), and dialled as wss://host:443/mousse-net/1.
      targets.set(address, { way, address: parsed?.canonical ?? address })
    }
    if (device.sshRoute) targets.set('ssh', { way: 'direct', address: device.sshRoute })
    for (const destination of device.relay?.allowed ?? []) targets.set(destination, { way: 'relay', destination })
    return targets
  }

  private async checkRoutes(node: NodeId, entry: RouteCheck, targets: Map<string, RouteTarget>): Promise<void> {
    const { helper, identity, view } = entry
    const current = () => this.helper === helper && this.routeChecks.get(node) === entry &&
      this.started?.peers.serving(node)?.endpoint === identity && !this.started.rt.policy.get(node).blocked
    try {
      const { preference } = await helper.request('path.preference', { identity })
      entry.failures = 0
      if (preference && typeof preference === 'object') {
        const saved = preference as RouteTarget
        view.preferred = [...targets].find(([, t]) => t.way === saved.way &&
          t.address === saved.address && t.destination === saved.destination)?.[0] ?? 'unavailable'
        // The preference read and the callback hello can finish in either order.
        const path = this.started?.sessions.inUse(node)
        if (current() && path?.reversed && isDirectClient(path) && !helper.holds(identity, 'out')) {
          void helper.dial(identity, node, 'automatic').catch(() => undefined)
        }
      }
      for (const check of view.checks) {
        if (!current()) return
        if (check.standby || entry.activeKeys.has(check.key)) continue
        try {
          const { ms } = await helper.request('path.try', { identity, ...targets.get(check.key), activate: false })
          if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) check.ms = Math.round(ms)
          else check.failed = true
        } catch (error) {
          const code = helperCode(error)
          const reason = typeof (error as { details?: { reason?: unknown } })?.details?.reason === 'string'
            ? (error as { details: { reason: string } }).details.reason
            : undefined
          if (code === 'busy') check.busy = true
          else if (code === 'no_candidates' || /no candidate answered as this host \(\)/i.test(reason ?? ''))
            check.notFound = true
          else {
            check.failed = true
            // Its grant here leaves that way out (its Routes on that computer).
            if (code === 'route_not_allowed') check.refused = true
          }
        }
        if (current()) this.changed()
      }
    } catch {
      // Pairing can publish the device before the helper has stored its peer.
      // Wake the open panel even if no more connection events arrive.
      if (!current()) return
      entry.failures = Math.min(8, entry.failures + 1)
      for (const check of view.checks) check.busy = true
    } finally {
      entry.until = Date.now() + (entry.failures ? Math.min(60_000, 250 * 2 ** entry.failures) : 60_000)
      if ((entry.failures || view.checks.some(check => check.busy)) && current()) this.changed()
    }
  }

  /**
   * The ways `node` may use to reach this computer (`grants.list[].ways`), and the way of the connection it dialled
   * here now (one that rides this computer's own dial came over no way of its).
   */
  private inbound(node: NodeId, grant: string): NetEngineInbound {
    const ways = this.grantWays.of(grant)
    const dialled = this.require()
      .sessions.openRoutes()
      .find((open) => open.node === node && (open.direction === 'inbound') !== open.reversed)
    const route = deviceRoute(dialled?.route)
    return { ...(ways ? { ways: openWays(ways) } : {}), ...(route ? { route } : {}) }
  }

  /**
   * One whole way to a device (Same network, Tailscale, a tunnel, SSH, a relay) on or off, in both directions: its way
   * in, and every route this computer dials it on. The last one is turned off only with `force`.
   */
  async setWay(node: NodeId, way: DeviceWay, on: boolean, force = false): Promise<void> {
    this.require()
    try {
      await this.deviceWays.set(node, way, on, force)
    } finally {
      this.tellAccess(node)
    }
  }

  /**
   * What `node` (every device, without one) may do here, or where it may reach this computer, changed: it hears so over
   * its own connection and asks again (`bridge.access.mine`), a phone (`sessions`) and a computer (`access`) alike.
   */
  private tellAccess(node?: NodeId): void {
    this.started?.sessions.accessChanged(node)
    this.started?.access.changedHere(node)
  }

  async chooseRoute(node: NodeId, key: string): Promise<void> {
    const helper = this.running()
    this.refuseCutOff(node)
    const device = this.devices().find(d => d.node === node)
    const row = this.require().peers.serving(node)
    if (!device?.routeChoice || !row) throw new NetError('forbidden')
    const target = key === 'automatic' ? 'automatic' : this.routeTargets(device).get(key)
    if (!target) throw new NetError('bad_request')
    try {
      if (target === 'automatic') await helper.request('path.preference', { identity: row.endpoint, preference: null })
      try {
        await helper.dial(row.endpoint, node, target)
      } catch (error) {
        // A handoff already owns the candidate slot. Save the choice and let
        // the selector reconcile it when the current handoff settles.
        if (target === 'automatic' || helperCode(error) !== 'busy' || this.helper !== helper ||
            this.require().peers.serving(node)?.endpoint !== row.endpoint) throw error
        await helper.request('path.preference', { identity: row.endpoint, preference: target })
      }
    } finally {
      // Preferences belong to the endpoint, including any second pairing.
      for (const [id, entry] of this.routeChecks) if (entry.identity === row.endpoint) this.routeChecks.delete(id)
      this.changed()
    }
  }

  /** Asks the helper to connect to a pairing; its client attaches when the connection comes up. */
  async dial(node: NodeId): Promise<void> {
    const row = this.require().peers.serving(node)
    if (!row || row.deviceKind || !this.helper) throw new NetError('peer_offline')
    await this.helper.dial(row.endpoint, row.localId)
  }

  /** A connection the helper reports up for one of this profile's pairings. */
  attach(connection: EngineConnection): Promise<void> {
    const started = this.require()
    const row = started.peers.serving(connection.peer)
    const telling = row ? undefined : started.pairing.tellRemoved(connection)
    if (telling) return telling
    if (!row || (row.deviceKind && connection.direction === 'outbound')) {
      connection.close('unknown_peer')
      return Promise.reject(new NetError('revoked'))
    }
    return started.sessions.attach(connection)
  }

  /**
   * Revocation or removal: within one turn the pairing's handlers are aborted, its subscriptions, blob reads and
   * staged writes end, the terminals it attached end, and its connections close. Idempotent.
   */
  teardown(node: NodeId): void {
    const started = this.started
    if (!started) return
    started.revocations.get(node)?.abort()
    started.revocations.delete(node)
    started.rt.rpc.abortCaller(node)
    started.sessions.teardown(node, 'grant_revoked')
    // Its editor tunnels end and what the endpoint started for it stops (its row is removing, or its grant gone).
    started.editor.reconcile()
    this.options.bridge()?.releaseNode(node)
  }

  /**
   * At a block: what this computer runs for the device ends (its calls, subscriptions, private streams and terminals),
   * as at a revocation. Its connections stay, and every call on them is refused.
   */
  private stopServing(node: NodeId): void {
    const started = this.started
    if (!started) return
    started.revocations.get(node)?.abort()
    started.revocations.delete(node)
    started.rt.rpc.abortCaller(node)
    started.sessions.endServing(node)
    started.editor.reconcile()
    this.options.bridge()?.releaseNode(node)
  }

  /**
   * One direction removed (it no longer uses this computer): what it runs here ends as a revocation's does, and its
   * connections here close; this computer's own clients of it stay. Idempotent.
   */
  endInbound(node: NodeId): void {
    const started = this.started
    if (!started) return
    started.revocations.get(node)?.abort()
    started.revocations.delete(node)
    started.rt.rpc.abortCaller(node)
    started.sessions.closeHosts(node, 'grant_revoked')
    started.editor.reconcile()
    this.options.bridge()?.releaseNode(node)
  }

  // ---------------------------------------------------------------- the peer directory's engine half

  alternateRoutes(eligible: ReadonlySet<NodeId>): Set<NodeId> {
    const started = this.started
    const conflicts = this.computerConflicts()
    if (!started || !conflicts.length) return new Set()
    const serving = started.peers.all().filter(row => eligible.has(row.localId) && isServingState(row.state))
    const primary = verifiedRoutes(
      serving.map(row => ({ node: row.localId, deviceId: DeviceRegistry.keyOf(row.endpoint) })),
      conflicts,
      row => started.sessions.online(row.node),
      row => pathPriority(started.sessions.route(row.node))
    )
    return new Set(serving.filter(row => !primary.has(row.localId)).map(row => row.localId))
  }

  rows(): PeerRow[] {
    const started = this.started
    if (!started) return []
    const current = mousseVersion()
    return started.peers
      .all()
      .filter((row) => isServingState(row.state))
      .map((row) => {
        // Online and last seen are the computer's one status (`docs/plans/online-status.md`).
        const status = this.computerStatus(row.localId)
        const online = row.deviceKind ? started.sessions.serving(row.localId) : status?.kind === 'online'
        let seen: ReturnType<PeerPresence['get']>
        try {
          seen = this.presence(started).get(row.localId)
        } catch {
          // Presence is a convenience; the list works without it.
        }
        // A phone runs the phone app, whose version is its own: never compared with this computer's.
        const standing = row.deviceKind ? undefined : versionStanding(seen, current)
        const lastSeenAt = online ? Date.now() : (status?.lastSeenAt ?? seen?.lastSeenAt)
        return {
          node: row.localId,
          name: row.name,
          caps: ['read', 'chat', 'write', 'terminal', 'settings'],
          kind: row.deviceKind ? 'phone' : 'computer',
          policy: policyView(started.rt.policy.saved(row.localId)),
          self: false,
          keeper: false,
          connection: online ? 'connected' : 'disconnected',
          routeHeld: false,
          revoked: false,
          state: deviceStateOf(status),
          source: 'engine',
          ...(status ? { computerStatus: status } : {}),
          // What the computer said of itself when it last connected. One that said nothing (an older build, or
          // one this computer does not use) has no version and is never called behind.
          ...(seen?.version ? { version: seen.version } : {}),
          ...(seen?.platform ? { platform: seen.platform } : {}),
          ...(seen?.arch ? { arch: seen.arch } : {}),
          ...(seen?.update ? { update: seen.update } : {}),
          ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
          olderThanThis: standing === 'behind',
          newerThanThis: standing === 'newer',
          ...(standing === 'channel' ? { otherChannel: true } : {})
        }
      })
  }

  /** The pairings whose last hello here said their version (`calledBy`). */
  private readonly helloSaid = new Set<NodeId>()
  /** The pairings' last version and time seen, in the profile's net database; its table is made on first use. */
  private presenceStore?: PeerPresence
  private presence(started: Started): PeerPresence {
    if (this.presenceStore?.db !== started.rt.db) {
      ensurePresenceTable(started.rt.db, ENGINE_PRESENCE_TABLE)
      this.presenceStore = new PeerPresence(started.rt.db, { now: () => Date.now() }, ENGINE_PRESENCE_TABLE)
    }
    return this.presenceStore
  }
  /** Writes what was seen of a pairing; best effort, never affecting a session. */
  private notePeer(write: (presence: PeerPresence) => void): void {
    const started = this.started
    if (!started || started.ending) return
    try {
      write(this.presence(started))
    } catch {
      // Stopping, or the database is busy: written again at the next connection.
    }
  }
  /**
   * A pairing's client is up: note when, and ask the computer its version and whether it updates itself (`net.info`).
   * When it can't be asked, what it said before is dropped, so a computer updated since is never left called behind.
   */
  /** Asks `node` what it runs and keeps the answer; returns it, or undefined when there was none. */
  private async askPeerInfo(node: NodeId): Promise<ReturnType<typeof parsePeerInfo>> {
    const started = this.started
    if (!started) return undefined
    this.notePeer((presence) => presence.opened(node, { direction: 'out' }))
    let info: ReturnType<typeof parsePeerInfo>
    try {
      info = parsePeerInfo(
        await started.sessions
          .client(node)
          .rpc('net.info', {}, { id: newId('rpc'), deadlineMs: engineLimits().peerInfoDeadlineMs })
      )
    } catch {
      info = undefined
    }
    if (this.started !== started) return undefined
    this.notePeer((presence) => (info ? presence.info(node, info) : this.helloSaid.has(node) ? presence.unasked(node) : presence.unknown(node)))
    this.changed()
    return info
  }
  /**
   * `net.update.there` for a pairing: asks it again what it runs (`refresh`), or one step of updating it (`update.*`).
   * Only a computer this one uses (its client here) can be asked, and only as its status lets a call through
   * (`updateThereGated`).
   */
  async updateThere(params: UpdateThereParams): Promise<unknown> {
    return updateThereGated(this.gate(), params, (node) => this.askPeerInfo(node))
  }
  /** How often each pairing said that what it lets this computer do there changed (`access.changed`). */
  private readonly accessSaid = new Map<NodeId, number>()
  /** `bridge.access.there` for a pairing: what that computer lets this one do there now, over the connection that is up. */
  async accessThere(node: NodeId): Promise<BridgeAccessThere> {
    const started = this.started
    const there = await askAccessThere(async (method, params, options) => {
      if (!started) throw new NetError('peer_offline')
      return started.sessions.client(node).rpc(method, params, options)
    })
    const reach = there.state === 'known' ? there.access.reach : undefined
    // One that can't be taken in now is taken in with the next answer.
    if (reach && this.started === started) void this.deviceWays.learn(node, reach).catch(() => undefined)
    return there
  }
  /**
   * The one status gate of a call to a pairing (`RoutedClient.reach`/`explain`), for what this service sends itself.
   * `askPeerInfo` stays off it: it is what the status is made from, asked when a link comes up.
   */
  private gate(): StatusGate {
    const client = this.options.bridge()?.router.client
    if (!client) throw new NetError('disabled')
    return client
  }
  isEngine(node: NodeId): boolean {
    return !!this.started?.peers.get(node)
  }
  serving(node: NodeId): boolean {
    return !!this.started?.peers.serving(node)
  }
  accepted(node: NodeId): boolean {
    const started = this.started
    return !started || started.pairing.accepted(node)
  }
  name(node: NodeId): string | undefined {
    return this.started?.peers.get(node)?.name
  }
  /**
   * Which computer needs a Mousse update while `node` is cut off for its version (pair-with-IP design §5): nothing
   * of it is used then, not even a session that outlived the refusal, until a connection agrees a version.
   */
  cutOff(node: NodeId): 'there' | 'here' | undefined {
    const row = this.started?.peers.get(node)
    return row ? needsUpdate(this.refusals?.get(row.endpoint.toLowerCase()), false)?.who : undefined
  }
  /**
   * A device cut off for its version is disabled: what it may do here, its routes and the other direction are not
   * changed until a connection agrees a version (a dialog opened before the refusal saves nothing). Remove, its update
   * and Check again stay.
   */
  refuseCutOff(node: NodeId): void {
    const who = this.cutOff(node)
    if (!who) return
    const name = this.started?.peers.get(node)?.name ?? 'The other computer'
    throw new NetError(
      'incompatible_peer',
      who === 'here' ? `Update Mousse here to use ${name}.` : `${name} needs a Mousse update.`,
      { details: { reason: 'needs_update' } }
    )
  }  /**
   * Opens one live view of a thread's browser there: a `mousse.rpc` stream of the pairing's thread lane, as bulk
   * (`THREAD_VIEW_STREAM_METHOD`), so its pictures go behind the thread's chat, calls and terminals.
   */
  openThreadView(node: NodeId): EngineStream {
    const started = this.started
    if (!started || !started.peers.serving(node) || this.isPhone(node)) throw new NetError('peer_offline')
    if (this.cutOff(node)) throw new NetError('incompatible_peer')
    return started.sessions.client(node).connection.open('mousse.rpc', THREAD_VIEW_STREAM_METHOD)
  }

  client(node: NodeId): BridgeClient {
    const started = this.started
    if (!started || !started.peers.serving(node) || this.isPhone(node)) throw new NetError('peer_offline')
    if (this.cutOff(node)) throw new NetError('incompatible_peer')
    this.renewIfDue()
    return started.sessions.client(node)
  }
  /** Its status now (fed first from what is known, so a read never trails a change); undefined for no serving pairing. */
  computerStatus(node: NodeId): ComputerStatus | undefined {
    return this.syncStatuses(node)
  }
  /** Hears each computer whose status changed (or went with its pairing). */
  onComputerStatus(listener: (node: NodeId) => void): () => void {
    return this.statuses.onChange((node) => listener(node))
  }
  online(node: NodeId): boolean {
    return this.computerStatus(node)?.kind === 'online'
  }
  /** Binds a stream this computer reads to the pairing it reads it from (in the caller's transaction). */
  bind(stream: StreamId, node: NodeId): void {
    this.require().peers.bind(stream, node)
  }
  /** A stream read from a pairing reads only while it is bound to one that is still serving (§3.4, on reopen). */
  verifyStream(stream: StreamId): void {
    const started = this.started
    const node = started?.peers.binding(stream)
    if (!started || !node || !started.peers.serving(node)) throw new NetError('forbidden')
  }
  publish(stream: StreamId, _record: StoredRecord): void {
    this.started?.sessions.notify(stream)
  }
  publishDelta(stream: StreamId, data: unknown, key?: string): void {
    this.started?.sessions.publishDelta(stream, data, key)
  }
  failStream(stream: StreamId, code: import('../../shared/net').NetErrorCode): void {
    this.started?.sessions.fail(stream, code)
  }
  isSubscribed(stream: StreamId, node?: NodeId): boolean {
    return !!this.started?.sessions.isSubscribed(stream, node)
  }
  isRead(stream: StreamId, node?: NodeId): boolean {
    return !!this.started?.sessions.isRead(stream, node)
  }
  endServing(node: NodeId, filter?: (stream: StreamId) => boolean): void {
    this.started?.sessions.endServing(node, filter)
  }

  // ---------------------------------------------------------------- checks

  private require(): Started {
    if (!this.started) throw new NetError('disabled')
    return this.started
  }

  /**
   * The join of computer ids and pairings (`EngineComputers`) while the engine runs: references resolve through it
   * (`refs/threadRefs.ts`). Undefined while networking is off.
   */
  computers(): EngineComputers | undefined {
    // Off: the pairings as stored, when networking's storage is open, so a reference still names its computer (each
    // offline). Storage is never opened for this.
    const stored = this.storedPairings()
    return stored && new EngineComputers(stored)
  }

  private storedPeers?: { db: NetDatabase; peers: DeviceRegistry }

  private registry(db: NetDatabase): DeviceRegistry {
    if (this.storedPeers?.db !== db) this.storedPeers = { db, peers: new DeviceRegistry(db) }
    return this.storedPeers.peers
  }

  /** What the computer reset leaves behind with the old network key, from the endpoint's saved settings. */
  private resetLoses(): Pick<NetEngineStatus, 'resetLoses'> {
    const lost = lostWithEndpoint(this.endpointPath)
    return lost.plus || lost.relays ? { resetLoses: lost } : {}
  }

  /** Computers proven from two endpoints at once (`EngineComputers.conflicts`), for Devices. */
  private computerConflicts(): NonNullable<NetEngineStatus['computerConflicts']> {
    return this.started ? new EngineComputers(this.started.peers).conflicts() : []
  }

  /**
   * The computer reset, as one staged commit: a new network key too, so every device meets an endpoint it doesn't
   * know and the next pairing with it is a real ceremony on both sides. The helper stops; its endpoint goes aside through
   * the key-replacement path (`recovery.json` first); then `commit` makes the new computer key. A failure before the new
   * id is recorded puts the endpoint back and starts the helper again, and the reset fails as a whole; one after it
   * (`ComputerResetUnfinished`: the key file did not move into place) keeps the endpoint aside, so the new id never
   * meets the old network key, and the next load finishes the computer key. A stop between the two steps
   * leaves a new network key under the old computer id, as a lost key does, never the other way round. Every live
   * connection goes with the helper. With no endpoint made yet, only `commit` runs.
   */
  async replaceKey(commit: () => void): Promise<void> {
    if (!existsSync(join(this.endpointPath, 'identity.json'))) return commit()
    const supervisor = this.supervisor
    await supervisor?.stop()
    const restart = () => {
      if (supervisor && this.supervisor === supervisor && this.started && !this.started.ending && this.settings()?.enabled)
        supervisor.start()
    }
    const earlier = this.recovery()
    const aside = this.setKeyAside('reset')
    if (aside.outcome !== 'again') {
      restart()
      throw new NetError('identity_unsaved', 'The network key could not be set aside.')
    }
    try {
      commit()
    } catch (error) {
      // The new id is committed: the reset goes on, with a new network key too.
      if (error instanceof ComputerResetUnfinished) {
        restart()
        throw error
      }
      // The computer key stays as it was, and so does the network key.
      try {
        renameSync(aside.path, this.endpointPath)
        if (earlier) atomicWriteJsonSync(this.recoveryPath, earlier)
        else rmSync(this.recoveryPath, { force: true })
      } catch {
        // The endpoint stays aside: the next start makes a new one, under the old computer id, as a lost key does.
      }
      restart()
      throw error
    }
    restart()
  }

  /** This computer's endpoint while its helper runs (the helper's `hello` names it). */
  private helperIdentity(): string | undefined {
    const identity = this.helper?.info.identity
    return typeof identity === 'string' && identity ? identity : undefined
  }

  private callerOf(connection: EngineConnection): EngineCaller {
    const started = this.require()
    const row = started.peers.serving(connection.peer)
    const self = started.rt.identity.self()
    if (!self || connection.direction !== 'inbound') throw new NetError('policy_denied')
    if (!row || !row.grant) {
      if (connection.endpoint && this.plus.account.awaiting(connection.endpoint)) throw new NetError('awaiting_approval')
      throw new NetError('revoked')
    }
    if (row.grant !== connection.grant) throw new NetError('stale_generation')
    return {
      source: 'engine',
      node: row.localId,
      user: self.user,
      grant: row.grant,
      endpoint: row.endpoint
    }
  }

  /**
   * §4.4: an engine caller reads only a private stream bound to it (open, its reader, its bound reader, and allowed by
   * current policy for the stream's kind: thread sharing for the routed kinds, the bot level and the bot's Devices for
   * the bot streams) or a request artifact of its own.
   */
  private assertReadable(stream: StreamId, caller: EngineCaller): void {
    const started = this.require()
    const bridge = this.options.bridge()
    const row = started.peers.serving(caller.node)
    if (!row || !row.grant) throw new NetError('revoked')
    if (row.grant !== caller.grant) throw new NetError('stale_generation')
    if (!bridge) throw new NetError('policy_denied')
    const descriptor = bridge.threads.store.getStream(stream)
    if (!descriptor) throw new NetError('policy_denied')
    if (descriptor.kind === 'node.artifact') {
      if (!bridge.artifacts.canRead(stream, caller)) throw new NetError('policy_denied')
      return
    }
    const access = bridge.threads.privateAccess(stream)
    if (!access || !access.open || access.reader !== caller.node) throw new NetError('policy_denied')
    const bound = bridge.threads.boundReader(stream)
    if (bound !== undefined && bound !== caller.node) throw new NetError('policy_denied')
    const policy = started.rt.policy.get(caller.node)
    if (policy.blocked)
      throw new NetError('forbidden', undefined, { details: { reason: 'blocked' } })
    // A bot stream (the bots feed, a bot's chat) stands apart from thread sharing: the device's bot level and the bot's
    // Devices keep it, read on every batch through `access.open` above.
    if (isBotStreamKind(access.kind)) return
    if (this.options.net.nodePolicyConfig().workOnThreads === false)
      throw new NetError('policy_denied', undefined, { details: { reason: 'setting_off' } })
    if (access.kind === 'terminal' && !policy.terminal)
      throw new NetError('policy_denied', undefined, { details: { reason: 'terminal_off' } })
  }

  private canFetchBlob(stream: StreamId, blob: BlobId, caller: EngineCaller): boolean {
    const bridge = this.options.bridge()
    if (!bridge) return false
    try {
      this.assertReadable(stream, caller)
    } catch {
      return false
    }
    return this.started!.rt.blobs.isReferenced(blob, stream)
  }

  /** The engine `verify` callback: the stream is bound to this client's pairing, which is serving and live. */
  private verifyIngest(stream: StreamId, client: EngineClient): void {
    const started = this.require()
    if (
      started.peers.binding(stream) !== client.node ||
      !started.peers.serving(client.node) ||
      client.state() !== 'open'
    )
      throw new NetError('forbidden')
  }
}

/** Whether the profile at `home` has the new networking's switch on. */
export function engineOn(home: string): boolean {
  try {
    const value = JSON.parse(readFileSync(join(home, 'net-engine', 'settings.json'), 'utf8')) as {
      enabled?: unknown
    }
    return value?.enabled === true
  } catch {
    return false
  }
}

/** A helper's refusal of the owner's addresses, as the row's dialog says it. */
function addressError(error: unknown): unknown {
  const code = helperCode(error)
  if (code === 'bad_route' || code === 'forbidden_address')
    return new NetError('bad_request', "That address can't be dialled.", { details: { reason: code } })
  if (code === 'needs_relay')
    return new NetError('bad_request', 'Direct QUIC needs a relay. Add one first.', { details: { reason: code, helper: code } })
  return error
}

const strings = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []

/** `hello.routes_config` (or a `routes.config` reply's `routes`) as the status shows it. */
function readReach(value: unknown, info: Record<string, unknown>): NetEngineReach {
  const config = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const unbound = strings(info.unbound)
  const port =
    typeof config.port === 'number'
      ? config.port
      : typeof info.port === 'number'
        ? info.port
        : undefined
  return {
    lan: config.lan === true,
    tailnet: config.tailnet === true,
    public: strings(config.public),
    ...(typeof config.forward_to === 'string' && config.forward_to
      ? { forwardTo: config.forward_to }
      : {}),
    tunnels: strings(config.tunnels),
    ...(port !== undefined ? { port } : {}),
    ...(typeof info.ws_port === 'number' ? { wsPort: info.ws_port } : {}),
    ...(unbound.length ? { unbound } : {})
  }
}

/** A Reach change as `routes.config` takes it: only the fields given, each checked first. */
export function reachRequest(change: Partial<NetEngineReach>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof change.lan === 'boolean') out.lan = change.lan
  if (typeof change.tailnet === 'boolean') out.tailnet = change.tailnet
  if (change.public !== undefined)
    out.public = change.public.map((entry) => {
      const route = ownerRoute(entry)
      const parsed = route ? parseRoute(route) : undefined
      const cls = parsed ? routeClass(parsed) : 'forbidden'
      if (!parsed || parsed.kind !== 'tcp' || cls === 'forbidden' || cls === 'lan')
        throw new NetError('bad_request', 'Use the public address and port, like 203.0.113.7:47100.', {
          details: { reason: 'bad_public' }
        })
      return parsed.canonical
    })
  if (change.forwardTo !== undefined) {
    const value = change.forwardTo.trim()
    if (value && !automatic(`tcp://${value}:1`))
      throw new NetError('bad_request', "Use this computer's LAN address, like 192.168.1.20.", {
        details: { reason: 'bad_forward_to' }
      })
    out.forward_to = value || null
  }
  if (change.tunnels !== undefined)
    out.tunnels = change.tunnels.map((entry) => {
      const route = ownerRoute(entry)
      if (!route || parseRoute(route)?.kind !== 'wss')
        throw new NetError('bad_request', "Use the tunnel's https:// address.", {
          details: { reason: 'bad_tunnel' }
        })
      return route
    })
  if (change.port !== undefined) {
    if (!Number.isSafeInteger(change.port) || change.port < 1 || change.port > 65535)
      throw new NetError('bad_request', 'Use a port from 1 to 65535.', {
        details: { reason: 'bad_port' }
      })
    out.port = change.port
  }
  return out
}

/** A refused `routes.config`, as Settings says it. */
function reachError(error: unknown): unknown {
  const code = helperCode(error)
  if (code === 'bad_forward_to' || code === 'not_local')
    return new NetError('bad_request', "That address isn't on this computer.", {
      details: { reason: code }
    })
  if (code === 'bad_route' || code === 'forbidden_address')
    return new NetError('bad_request', "That address can't be used.", { details: { reason: code } })
  if (code === 'port_in_use')
    return new NetError('conflict', 'Another app uses that port.', { details: { reason: code } })
  return error
}



type RouteTarget = { way: 'lan' | 'direct' | 'relay'; address?: string; destination?: string }
interface RouteCheck {
  failures: number
  identity: string
  helper: EngineHelper
  signature: string
  activeKeys: ReadonlySet<string>
  until: number
  view: NonNullable<NetEngineDevice['routeChoice']>
}

/** Targets already proven by the live connection, so route checks skip re-probing them. */
function activeRouteKeys(
  device: Pick<NetEngineDevice, 'route' | 'routeAddress' | 'viaDestination' | 'ssh' | 'sshRoute' | 'dialledThere'>,
  targets: Map<string, RouteTarget>
): Set<string> {
  const keys = new Set<string>()
  if (!device.route) return keys
  if (device.route === 'lan' && targets.has('local')) keys.add('local')
  if (device.dialledThere) return keys
  if (device.route === 'relay') {
    const dest = device.viaDestination ? relayDestination(device.viaDestination) : undefined
    if (dest) {
      for (const [key, target] of targets) {
        if (target.way === 'relay' && target.destination && relayDestination(target.destination) === dest) keys.add(key)
      }
    }
    return keys
  }
  const identity = (address: string) => parseRoute(address)?.canonical ?? address.trim()
  if (device.routeAddress) {
    const active = identity(device.routeAddress)
    const sshMatch =
      (device.sshRoute && identity(device.sshRoute) === active) ||
      (device.ssh && identity(`ssh://${device.ssh}`) === active)
    if (sshMatch && targets.has('ssh')) keys.add('ssh')
    for (const [key, target] of targets) {
      if (target.way !== 'relay' && key !== 'local' && key !== 'ssh' && target.address && identity(target.address) === active)
        keys.add(key)
    }
    return keys
  }
  if (device.route === 'ssh' && targets.has('ssh')) keys.add('ssh')
  return keys
}
