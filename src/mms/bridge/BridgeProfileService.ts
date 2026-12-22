import { join } from 'node:path'
import { accessPresetOf } from '../../shared/net/accessPresets'
import type { MmsProfileServices } from '../MmsProfileServices'
import type { NetDomainComposition, NetRuntime, NetService } from '../net/NetService'
import type { BotRuntimeAdapter, Clock, RpcCaller, RpcContext, SyncSession } from '../net/contracts'
import { systemClock } from '../net/clock'
import { NodeStreamAuthority } from '../net/sync/nodeAuthority'
import {
  NetError,
  isId,
  newId,
  type Roster,
  type PresenceMessage,
  type BotId,
  type NodeId,
  type StreamId
} from '../../shared/net'
import { parseProtocolJson, canonicalJson } from '../net/sync/codec'
import { SpaceProfileService } from '../spaces/SpaceProfileService'
import { SpaceArchiveService } from '../spaces/archive/SpaceArchiveService'
import { SpaceCurrentIdentity } from '../spaces/SpaceCurrentIdentity'
import { BotProfileService, type NativeBotComposition } from '../bots/space/BotProfileService'
import { BridgeArtifacts } from './artifacts'
import { remoteComputersPort } from './routed/remoteComputers'
import { BridgeHub } from './hub'
import { validateHubParams } from './hub/validation'
import { MmsRemoteBackend, RemoteApi, ThreadStreamAdapter } from './remote'
import { MmsThreadSource } from './remote/MmsThreadSource'
import { LISTS_STREAM_THREAD_ID, MmsListsSource, readerListsKey, readerOfListsKey } from './remote/MmsListsSource'
import { copyLimits } from './copyLimits'
import { accountPhones, botTurnLimit, createBotReach, keepMakerInReach } from './remote/botReach'
import { offerBotsToPhones } from './remote/phoneBotOffers'
import { botDeviceAllowed } from '../../shared/bots/personal/deviceAccess'
import { otherComputersBots } from './routed/otherComputersBots'
import { RemoteBotOutbox } from './routed/RemoteBotOutbox'
import { BotCarrier } from './routed/BotCarrier'
import { qualifyId } from '../../shared/threadRef'
import { LegacyBotBrowsers, LegacyThreadBrowsers, type LegacyBotBrowserSource } from './remote/legacyBotBrowser'
import type { BotReachPort } from '../protocol/botReachPort'
import type { BotDeviceChoice } from '../../shared/bots/personal/deviceAccess'
import { remoteListMethods } from './remote/RemoteLists'
import { botDeviceLimitFrom, botOfSendMethod, openRemoteBotFile, remoteBotMethods } from './remote/RemoteBots'
import { BotStaging, stagedFileLost } from './remote/botStaging'
import { cleanDeviceName } from '../../shared/bridge/editorAsk'
import { phoneSpeechMethods } from './remote/speech'
import type { ThreadSourcePort } from './remote/ThreadStreamAdapter'
import { DispatchService, mmsDispatchRuntime, type DispatchRuntime } from './dispatch'
import { ProviderEventRelay } from './routed/providerEvents'
import { OwnerRoutes } from './routed/OwnerRoutes'
import { PeerDirectory } from './peers'
import { EditorAsks } from './routed/editorAsks'
import { ThreadRouter } from './routed/ThreadRouter'
import { MergedLists } from './routed/mergedLists'
import { launchRecordBot } from '../run/delegation/remoteLaunches'
import { RemoteBotRegistry } from './routed/RemoteBotRegistry'
import { RemoteBotFiles, type RemoteFilePage, type RemoteWebPiece } from './routed/remoteBotFiles'
import { RemoteBotApplets } from './routed/remoteBotApplets'
import { RemoteBotTellings } from './routed/RemoteBotTellings'
import type { RemoteBotMessage } from './remote/RemoteBots'
import { BotRouter } from './routed/BotRouter'
import { REMOTE_BOTS_DB, SqliteRemoteBots } from './routed/remoteBotStore'
import { RemoteAutomations } from './routed/remoteAutomations'
import { PrivateSources, raiseStreamListenerLimits } from './routed/privateSources'
import { RoutedStaging } from './routed/staging'
import { routedStreamsPort } from './routed/streamsPort'
import { isPrivateKey, PRIVATE_STREAM_END, privateRecordSubject, type PrivateSpec } from './remote/privateStreams'
import { BOT_STREAM_KINDS, isBotStreamKind, ROUTED_STREAM_KINDS, routedNetMethod } from '../../shared/bridge/routed'
import { isBotLiveKind, type LivePosition, type LiveSubject } from '../../shared/bridge/live'
import type { Channel } from '../netEngine/session/transport'
import { LiveViews } from './live/LiveViews'
import { liveSources } from './live/sources'
import type { BotFileRead, HeldReplyRead, StagedWrite } from '../netEngine/session/host'
import { busyError } from '../../shared/net/busy'
import { deviceLabelOf, deviceNameOf } from './routed/deviceName'
import { clearDeviceRules, deviceActivityOf, messageSendersOf, validateActivityParams } from './deviceActivity'
import type { BridgeActivityMethod, BridgeActivityParams } from '../../shared/bridge/deviceActivity'
import { BOT_FILE_BLOB_READS_PER_CALLER, BOT_FILE_PICTURES_VERSION } from '../../shared/bots/personal/remoteFiles'

/** Actual profile services own Bridge; no received DTO supplies a backend or path. */
export class BridgeProfileService {
  readonly spaces: SpaceProfileService
  readonly archives: SpaceArchiveService
  readonly bots: BotProfileService
  readonly currentIdentity: SpaceCurrentIdentity
  readonly threads: ThreadStreamAdapter
  readonly artifacts: BridgeArtifacts
  /** The other computers Bridge reaches, over v1 (while on) and engine pairings. */
  readonly peers: PeerDirectory
  readonly hub: BridgeHub
  /** Sends the actions of a thread on another of the user's computers to that computer. */
  readonly router: ThreadRouter
  /** The other computers' threads, projects and statuses as one list with this computer's. */
  readonly lists: MergedLists
  /** The bots of the other computers this one reaches, and the copies of their chats (not used by a window yet). */
  readonly remoteBots: RemoteBotRegistry
  /** Notifications here for those bots, as this computer's own bots notify. */
  readonly remoteTellings: RemoteBotTellings
  readonly botRouter: BotRouter
  /** This computer's bots' browsers as the phone apps released before the native browser watch and use them (`mousse.botview`). */
  readonly botViews: LegacyBotBrowsers
  /** This computer's threads' browsers as the user's other computers and phones watch and use them (`browser.view.*`). */
  readonly threadViews: LegacyThreadBrowsers
  private readonly routerStop = new AbortController()
  readonly dispatch: DispatchService
  private readonly remote: RemoteApi
  private readonly routes: OwnerRoutes
  /** What the user's other devices follow here live. */
  private readonly views: LiveViews
  private readonly admitLiveView: (caller: RpcCaller, subject: LiveSubject) => void
  private readonly editorAsks: EditorAsks
  private readonly staging: RoutedStaging
  private readonly clock: Clock
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly disposers = new Set<() => void | Promise<void>>()
  private readonly presenceJobs = new Map<
    string,
    { message: PresenceMessage; peer: SyncSession['peer']; bytes: number }
  >()
  private presenceBytes = 0
  private readonly domain: NetDomainComposition
  private stopped = false
  /** Whether a private stream may still be read: a bot stream only while its reader reaches it (the constructor). */
  private readonly botStreamReadable: (spec: PrivateSpec) => boolean
  private activated = false
  private disableDrains: Promise<unknown>[] = []
  private closing?: Promise<void>

  constructor(
    readonly options: {
      services: MmsProfileServices
      runtime: NetRuntime
      net: NetService
      clock?: Clock
      dispatchRuntime?: DispatchRuntime
      /** Trusted local immutable definitions and billing/containment evidence; never received over IPC or Sync. */
      nativeAdapters?: ReadonlyMap<string, NativeBotComposition>
      /** Tests only: scripted bot runtimes. Production never sets this. */
      trustedQaAdapters?: ReadonlyMap<string, BotRuntimeAdapter>
      /** The profile's peer directory; without one only v1 is reached. */
      peers?: PeerDirectory
    }
  ) {
    const { services, runtime: rt, net } = options
    this.peers = options.peers ?? new PeerDirectory({ net, engine: () => undefined })
    raiseStreamListenerLimits(services)
    // Which of the owner's devices reach which bot here, and at what level: each device's bot level (Settings, Devices)
    // and each bot's Devices (About), both kept on this computer. Every path that shows a bot to another device asks it.
    const access = services.botDeviceAccess
    const reach = createBotReach({
      access: (botId) => access.get(botId).access,
      choices: () => access.choices(),
      level: (node) =>
        services.netEngine?.phoneBotChoice(node as NodeId) === 'pending' ? 'off' : rt.policy.get(node as NodeId).bots,
      // A blocked device, or one not connected here, reads nothing here, so it does not hold a bot back from the
      // streams every device may read.
      devices: () =>
        this.peers
          .accountDevices()
          ?.filter(
            (node) => !rt.policy.isBlocked(node) && (services.netEngine?.phoneBotChoice(node) || this.peers.connected(node))
          ),
      changes: [
        (listener) => access.onChange(listener),
        (listener) => rt.policy.onChange(() => listener()),
        (listener) => rt.connections.onChange(() => listener()),
        (listener) => rt.identity.onRosterChanged(() => listener()),
        (listener) => this.peers.onChange(listener)
      ]
    })
    // Who last opened each device's bots feed, as the gate checked it: the feed's `grant` is that caller's check now.
    // A device that changes keys connects again and opens its feed again, so the one kept is its current one.
    const feedCallers = new Map<string, RpcCaller>()
    const botReach: BotReachPort = {
      ...reach,
      isPhone: (node) => services.netEngine?.phoneBotChoice(node as NodeId) !== undefined,
      enrolledPhone: (node) =>
        services.netEngine?.phoneBotChoice(node as NodeId) === 'saved' || net.recordedNodeKind(node as NodeId) === 'phone',
      grant: (node) => {
        const caller = feedCallers.get(node)
        if (!caller) return undefined
        try {
          return net.botGrant(caller)
        } catch {
          // Not enrolled now: the device asks `bridge.access.mine`, which says why.
          return undefined
        }
      },
      // A bot turn held to a device (its message, a schedule or reminder it added, the work they start) acts on threads
      // no wider than the device may here now, and only reads them once the device no longer reaches the bot.
      turnLimit: botTurnLimit({
        blocked: (node) => rt.policy.isBlocked(node as NodeId),
        present: () => this.peers.accountDevices(),
        canReach: (botId, node) => reach.canReach(botId, node),
        limit: (node) => rt.policy.get(node as NodeId).maxPermissionMode
      }),
      devices: async () => {
        const view = (await this.peers.nodes()) as {
          nodes: Array<{
            node: NodeId
            name?: string
            kind?: string
            self?: boolean
            revoked?: boolean
            connection?: string
            policy?: { bots?: string }
          }>
        }
        // Every device of the account, connected now or not: a paired computer that is only offline is still offered,
        // so saving Devices never drops it.
        return view.nodes
          .filter((entry) => !entry.self && !entry.revoked)
          .map((entry): BotDeviceChoice => ({
            node: entry.node,
            name: cleanDeviceName(entry.name || 'Unnamed device'),
            kind: entry.kind === 'phone' || entry.kind === 'computer' ? entry.kind : 'unknown',
            ...(entry.policy?.bots === 'off' ? { botsOff: true as const } : {})
          }))
      }
    }
    services.botReach = botReach
    // A device that leaves the account leaves every bot's list of chosen devices; read once now for any that left while
    // this computer was off. The first time the devices can be read after an update, every bot that reached every
    // device gets the devices linked then (`snapshotBotDevices`); until then such a bot reaches this computer alone.
    const dropRemoved = (): void => {
      services.snapshotBotDevices?.(() => this.peers.accountDevices())
      const present = this.peers.accountDevices()
      if (!present) return
      try {
        access.dropDevices((node) => present.includes(node as NodeId))
      } catch {
        // The list is read again at the next change; a device that left can't call here anyway.
      }
    }
    dropRemoved()
    const offRoster = rt.identity.onRosterChanged(() => dropRemoved())
    const offPeers = this.peers.onChange(() => dropRemoved())
    // A phone given bot access in Settings → Devices, or joining the account with it on, is put on every bot.
    const offers = services.phoneBotOffers
    // On a computer that is not the authority, what the authority last told it each device is.
    const phones = (): NodeId[] | undefined => accountPhones(rt.identity, (node) => net.recordedNodeKind(node))
    const phoneOffers =
      offers && typeof services.setPhoneBotAccess === 'function'
        ? offerBotsToPhones({
            offers,
            phones,
            present: () => this.peers.accountDevices(),
            isPhone: (node) =>
              services.netEngine?.phoneBotChoice(node as NodeId) === 'saved' || !!phones()?.includes(node as NodeId),
            // A paired engine device answers its own bot access question; only the account's devices are looked up.
            resolveKind: async (node) =>
              services.netEngine?.phoneBotChoice(node as NodeId) !== undefined ? undefined : net.deviceKind(node as NodeId),
            learned: () => net.learnsNodeKinds(),
            level: (node) => rt.policy.get(node as NodeId).bots,
            blocked: (node) => rt.policy.isBlocked(node as NodeId),
            onAnyBot: (node) => access.choices().bots.some((choice) => botDeviceAllowed(choice, node)),
            ready: () => !!services.personalBots && !access.needsSnapshot(),
            addToEveryBot: (node) => services.setPhoneBotAccess(node, true),
            onPolicy: (listener) => rt.policy.onChange(listener),
            changes: [
              (listener) => access.onChange(listener),
              (listener) => rt.policy.onChange(() => listener()),
              (listener) => rt.connections.onChange(() => listener()),
              (listener) => rt.identity.onRosterChanged(() => listener()),
              (listener) => this.peers.onChange(listener),
              // The authority's answer may name a phone this computer did not know: it is seen for the first time.
              (listener) => net.onNodeKindsChanged(listener)
            ],
            warn: (message, error) => console.warn(message, error instanceof Error ? error.message : String(error))
          })
        : undefined
    // A message from a device that lost the bot, still waiting for its turn, is not delivered.
    const offWithdraw = reach.onChange(() => {
      const chat = services.personalBots?.service
      if (!chat) return
      // A device that left the account, or is blocked here, reaches no bot whatever each bot's choice says. When the
      // account's devices can't be read, only the two settings decide: a message is not dropped on a guess.
      const present = this.peers.accountDevices()?.filter((node) => !rt.policy.isBlocked(node))
      const left = (node: string): boolean => present !== undefined && !present.includes(node as NodeId)
      void this.track(chat.withdrawQueued((botId, node) => left(node) || !reach.canReach(botId, node))).catch(() => undefined)
    })
    this.disposers.add(() => {
      offRoster()
      offPeers()
      phoneOffers?.close()
      offWithdraw()
      reach.close()
      feedCallers.clear()
      if (services.botReach === botReach) services.botReach = undefined
    })
    this.clock = options.clock ?? systemClock
    this.spaces = new SpaceProfileService({
      runtime: rt,
      net,
      clock: this.clock,
      botAuthorization: {
        canWrite: (...args) => this.bots?.hostAuthorization.canWrite(...args) ?? false,
        canRegisterAccepted: (...args) =>
          this.bots?.hostAuthorization.canRegisterAccepted(...args) ?? false,
        canRegisterPrivateAccepted: (...args) =>
          this.bots?.hostAuthorization.canRegisterPrivateAccepted(...args) ?? false
      },
      canWriteBotRecord: (descriptor, envelope, peer) =>
        this.bots?.canWriteBotRecord(descriptor, envelope, peer) ?? false,
      currentPrivateRoster: (space, user) => {
        if (!this.currentIdentity) throw new NetError('meta_stale')
        return this.currentIdentity.currentPrivateRoster(space, user)
      },
      verifyBotRecord: (...args) => {
        if (!this.bots) throw new NetError('forbidden')
        this.bots.verifyHistory(...args)
      },
      canBotWrite: (...args) => this.bots?.canBotWrite(...args) ?? false,
      validateExecutionReferences: (...args) =>
        this.bots?.validateExecutionReferences(...args) ?? false,
      verifyPrivateBotRecord: (...args) => {
        if (!this.bots) throw new NetError('forbidden')
        this.bots.verifyHistory(...args)
      },
      onPrivateChanged: (...args) => this.bots?.onPrivateChanged(...args),
      // Authority publication and replica apply hooks both run only for ordinary
      // committed records. Snapshot validators verify history without admission.
      onStored: (record, descriptor) =>
        rt.db.afterCommit(() => {
          if (this.stopped || !net.v1On()) return
          for (const task of this.bots?.receiveStored(record, descriptor) ?? [])
            void this.track(task).catch(() => {})
        })
    })
    this.currentIdentity = new SpaceCurrentIdentity({
      runtime: rt,
      store: this.spaces.store,
      meta: this.spaces.meta,
      host: this.spaces.host,
      session: (space) => this.spaces.session(space),
      retainHistoryRoster: (signed) => this.spaces.evidence.retain(signed)
    })
    this.bots = new BotProfileService({
      isEnabled: () => net.v1On(),
      profileId: services.profileId,
      profileHome: services.getProfileHomeDir(),
      installationHome: services.getHomeDir(),
      runtime: rt,
      threads: services.threads,
      projects: services.projects,
      nativeAdapters: options.nativeAdapters,
      trustedQaAdapters: options.trustedQaAdapters,
      prepareAdmission: (input) => this.currentIdentity.prepareAdmission(input),
      preparePrivateAudience: (space, participants) =>
        this.currentIdentity.preparePrivateAudience(space, participants),
      verifyMentionAuthor: (...args) => this.currentIdentity.verifyMentionAuthor(...args),
      presenceIdentity: (space) => this.currentIdentity.presenceIdentity(space),
      presenceDisplayIdentity: (space) => this.currentIdentity.presenceDisplayIdentity(space),
      presenceClockEstimate: (_space, owner, node) => {
        // A relay's measured clock is not the signing subject's clock. Reuse
        // only an authenticated open session to that exact bot-host node.
        try {
          const session = net.session(node)
          if (
            session.state() !== 'open' ||
            session.peer.user !== owner ||
            session.peer.node !== node
          )
            return undefined
          return session.clockEstimate()
        } catch {
          return undefined
        }
      },
      spaces: {
        store: this.spaces.store,
        meta: this.spaces.meta,
        private: this.spaces.private,
        host: this.spaces.host,
        historyIdentity: this.spaces.client.options.identity,
        session: (space) => this.spaces.session(space),
        appendSigned: (entry) => this.spaces.appendSigned(entry),
        flush: (space) => this.spaces.flush(space)
      },
      sendPresence: (message) => net.publishPresence(message)
    })
    // One display stream per open thread, plus one reserved stream for the sidebar lists.
    const threadSource = new MmsThreadSource(services),
      listsSource = new MmsListsSource(services),
      // Each phone's own lists, with the bots it reaches; made when it opens them.
      readerLists = new Map<string, MmsListsSource>(),
      listsOf = (node: string): MmsListsSource => {
        let lists = readerLists.get(node)
        if (!lists) readerLists.set(node, (lists = new MmsListsSource(services, undefined, { reader: node })))
        return lists
      },
      // The streams one other computer of the user reads and nobody else does are stored under keys of
      // their own (see `remote/privateStreams.ts`) and sourced from what that computer may see.
      privateSources = new PrivateSources(services, rt.policy),
      source: ThreadSourcePort = {
        snapshot: (threadId) => {
          if (isPrivateKey(threadId)) return privateSources.snapshot(threadId)
          if (threadId === LISTS_STREAM_THREAD_ID) return listsSource.snapshot()
          const reader = readerOfListsKey(threadId)
          return reader ? listsOf(reader).snapshot() : threadSource.snapshot(threadId)
        },
        // A thread reads its newest messages before its stream opens, for a phone or another computer; the lists are small.
        warm: async (threadId) => {
          if (isPrivateKey(threadId)) await privateSources.warm(threadId)
          else if (threadId !== LISTS_STREAM_THREAD_ID && !readerOfListsKey(threadId))
            await threadSource.warm(threadId)
        },
        onThread: (threadId, listener, onError) => {
          if (isPrivateKey(threadId)) return privateSources.onThread(threadId, listener, onError)
          if (threadId === LISTS_STREAM_THREAD_ID)
            return listsSource.watch((value) => listener({ snapshot: true, value }), onError)
          const reader = readerOfListsKey(threadId)
          return reader
            ? listsOf(reader).watch((value) => listener({ snapshot: true, value }), onError)
            : threadSource.onThread(threadId, listener, onError)
        }
      }
    // A device's bot streams are its own and need no thread switch, only that it reaches them now: it is on the account
    // and not blocked here, its bot level is not Off, and (one bot's chat) that bot is there and its Devices include it.
    // Asked on every read; when it says no, the stream ends (`endLostBotStreams` below).
    const botStreamReadable = (spec: PrivateSpec): boolean => {
      if (!isBotStreamKind(spec.kind)) return true
      if (rt.policy.isBlocked(spec.reader as NodeId) || reach.level(spec.reader) === 'off') return false
      const present = this.peers.accountDevices()
      if (present && !present.includes(spec.reader as NodeId)) return false
      if (spec.kind === 'bots') return true
      return !!services.personalBots?.botIds().includes(spec.subject) && reach.canReach(spec.subject, spec.reader)
    }
    this.botStreamReadable = botStreamReadable
    this.threads = new ThreadStreamAdapter({
      privateReadable: botStreamReadable,
      db: rt.db,
      store: this.spaces.store,
      generations: rt.streams,
      identity: rt.identity,
      keys: rt.keys,
      clock: this.clock,
      source,
      unmetered: (threadId) => threadId === LISTS_STREAM_THREAD_ID || readerOfListsKey(threadId) !== undefined,
      // A phone's own lists are read by that phone alone, and carry the lists' usual thread id.
      boundReader: (threadId) => {
        const reader = readerOfListsKey(threadId)
        return reader ? { reader: reader as NodeId, subject: LISTS_STREAM_THREAD_ID } : undefined
      },
      // Served to v1 sessions and engine pairings alike, through the peer directory.
      isSubscribed: (stream, holder) => this.peers.isSubscribed(stream, holder as NodeId | undefined),
      isRead: (stream, holder) => this.peers.isRead(stream, holder as NodeId | undefined),
      // A private thread stream closed to make room: its reader opens it again when it needs it.
      onEvicted: (stream) => {
        void this.track(this.peers.failStream(stream, PRIVATE_STREAM_END)).catch(() => undefined)
      },
      isTurnActive: (threadId) => services.orchestrator.isTurnActive(threadId),
      onDelta: (stream, data, key) => this.peers.publishDelta(stream, data, key),
      onDeltaDiscard: (stream, matches) => this.peers.discardDeltas(stream, matches),
      onRecord: (stream, record) => {
        void this.track(this.peers.publish(stream, record))
      },
      onError: (_thread, error, stream) => {
        void this.track(this.peers.failStream(stream, error instanceof NetError ? error.code : 'internal'))
      }
    })
    this.remote = new RemoteApi(
      new MmsRemoteBackend(services, undefined, undefined, (node) => rt.policy.get(node).maxPermissionMode, (node) => accessPresetOf(rt.policy.get(node)) === 'full'),
      this.clock
    )
    for (const method of this.remote.methods())
      rt.rpc.register({
        ...method,
        family: 'bridge',
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // A phone's speech follows this computer's "Run on" choice. Only a device known to be a phone (as the bots tell
    // phones apart) has its requests sent on; another computer, or a device this computer cannot place, is served
    // here, so a request is sent on at most once.
    const speechCallerIsComputer = (node: string): boolean =>
      services.netEngine?.phoneBotChoice(node as NodeId) === undefined && this.options.net.recordedNodeKind(node as NodeId) !== 'phone'
    for (const method of phoneSpeechMethods(services.speechRelay, speechCallerIsComputer))
      rt.rpc.register({
        ...method,
        family: 'bridge',
        handle: (params, context) => this.track(method.handle(params, context))
      })
    rt.rpc.register({
      method: 'bridge.thread.open',
      family: 'bridge',
      capability: 'read',
      mutating: false,
      validate: (value) => validateHubParams('bridge.thread.open', value),
      handle: async (value, context) => {
        const threadId = (value as { threadId: string }).threadId
        // The lists open with bridge.lists.open, each device its own; no id opens another device's.
        if (threadId === LISTS_STREAM_THREAD_ID || readerOfListsKey(threadId) !== undefined) throw new NetError('stream_unknown')
        const descriptor = await this.threads.open(threadId, context.caller.node)
        return { descriptor, head: this.threads.store.head(descriptor.id) }
      }
    })
    // The methods another of the user's computers calls on the threads this one runs. Registered with
    // the rest of Bridge; each call is refused unless the owner's switch is on (see `NetService`).
    const staging = new RoutedStaging({
      db: rt.db,
      blobs: rt.blobs,
      store: this.threads.store,
      clock: this.clock,
      // The upload belongs to the staging request, so it is read through its request-bound artifact.
      // Values sent a part at a time (`routed.stage.part`).
      folder: join(services.getProfileHomeDir(), 'bridge', 'staging')
    })
    // Settings → Providers of this computer, worked on from another one: what its operations and changes were, kept in
    // memory for that computer's `providers.events` reads.
    const providerEvents = new ProviderEventRelay()
    const offHarness = services.harness?.instances.subscribe((event) => providerEvents.event(event))
    this.disposers.add(() => {
      offHarness?.()
      providerEvents.close()
    })
    // The bots' and threads' browsers: the native browser host's tabs. A bot's are its own threads' (`owns`), for both
    // the bot rows of today (`bots.browser.view`, `control`) and those of the phone apps released before it; a thread's
    // are its own (`LegacyThreadBrowsers`).
    const botBrowser: LegacyBotBrowserSource = {
      controls: services.browserHost.controls,
      latestTarget: owned => services.agentBrowser.latestTarget(owned),
      list: signal => services.browserHost.listTabs({ signal }),
      owns: (botId, threadId) => {
        if (services.personalBots?.liveBotOfThread(threadId) !== botId) return false
        const thread = services.threads.getThread(threadId)
        return !!thread && !thread.archivedAt && !thread.node && !thread.runsOn
      },
      input: (threadId, tabId, version, input, signal, focus) =>
        services.browserHost.sendInput(threadId, tabId, version, input, { signal, ...(focus !== undefined ? { focus } : {}) }),
      capture: (threadId, tabId, signal) => services.browserHost.captureFrame(threadId, tabId, { signal }),
      // A person's tab operations and address bar from another device, under their hold's rules (`LegacyBrowsers`).
      open: (threadId, url, signal) => services.browserHost.openTab(threadId, { signal, ...(url ? { url } : {}) }),
      close: (threadId, tabId, signal) => services.browserHost.closeTab(threadId, tabId, { signal }),
      personClosed: (threadId, tabId, runId) => services.browserHost.notifyPersonClosed(threadId, tabId, runId),
      navigate: (threadId, tabId, version, to, signal) => services.browserHost.navigate(threadId, tabId, version, to, { signal }),
      setPageSize: (threadId, tabId, page, signal) => services.browserHost.setPageSize(threadId, tabId, page, { signal })
    }
    // Its threads' browsers, watched and used from the user's other computers and its phones under the routed checks.
    this.threadViews = new LegacyThreadBrowsers({
      source: () => botBrowser,
      admit: (caller, threadId) => routes.admitThreadView(caller as RpcContext['caller'], threadId),
      mayUse: (caller) => routes.mayUseThreadBrowser(caller as RpcContext['caller']),
      shared: (threadId) => routes.sharesThread(threadId),
      // A device's access changing, or "Work on threads" going off here, ends at once what it may no longer have.
      onChange: (listener) => {
        const offPolicy = rt.policy.onChange(() => listener())
        const offWork = this.options.net.onWorkOnThreadsOff(() => listener())
        return () => {
          offPolicy()
          offWork()
        }
      }
    })
    const threadViews = this.threadViews
    this.disposers.add(() => threadViews.close())
    const routes = new OwnerRoutes({
      services,
      providerEvents,
      threadBrowsers: threadViews,
      rpc: rt.rpc,
      policy: rt.policy,
      audit: rt.audit,
      clock: this.clock,
      track: (work) => this.track(work),
      staging,
      streams: routedStreamsPort(this.threads, (stream) => {
        void this.track(this.peers.failStream(stream, PRIVATE_STREAM_END)).catch(() => undefined)
      }),
      // A device that has been away from this computer for ten minutes has its terminals ended.
      connected: (node) => this.peers.online(node),
      deviceName: (node) => this.peers.name(node, 'another computer'),
      // The first terminal a device opens: a desktop notification in the windows of this computer (none, for a
      // computer with no window, which has the audit row).
      onFirstTerminal: ({ name, threadId }) =>
        services.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: {
              kind: 'remote-terminal',
              device: name,
              ...(threadId ? { threadId, threadName: services.threads.getThread(threadId)?.name ?? '' } : {})
            }
          }
        }),
      // The first change a device makes on a thread here: a desktop notification, with where to limit it.
      onFirstUse: ({ name, threadId }) =>
        services.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: {
              kind: 'remote-work',
              device: name,
              ...(threadId ? { threadId, threadName: services.threads.getThread(threadId)?.name ?? '' } : {})
            }
          }
        }),
      // The first folder a device registers as a project here: a desktop notification, and a row of its own in the audit.
      onFirstProject: ({ name, projectName }) =>
        services.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: { kind: 'remote-project', device: name, ...(projectName ? { projectName } : {}) }
          }
        }),
      // Progress of a Git action goes to the one computer that started it, on its own channel stream.
      connectionEvent: async (caller, type, data) => {
        if (type === 'git.operation') this.threads.pushChannel(caller.node, type, data)
      }
    })
    routes.register()
    // Another computer asks for editor connections: a desktop notification and a prompt in the windows of this
    // computer (none, for a computer with no window, which has the `editor.ask` row in the audit and the CLI).
    const asks = new EditorAsks({
      policy: rt.policy,
      audit: rt.audit,
      clock: this.clock,
      name: (node) => deviceLabelOf(rt.identity, node, (other) => this.peers.nicknameOf(other)),
      // Read again when a person answers: a device that was revoked, or lost Works on threads, is not allowed here.
      stillAsking: async (node) => {
        const view = (await this.peers.nodes()) as {
          nodes: Array<{ node: NodeId; caps: string[]; revoked?: boolean }>
        }
        const found = view.nodes.find((entry) => entry.node === node)
        return !!found && !found.revoked && found.caps.includes('settings')
      },
      // The same code as the switch in Devices: roster check, the change, and the update windows wait for.
      allow: async (node) => {
        await net.request('bridge.policy', { node, editor: true })
      },
      onAsked: ({ name }) =>
        services.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'remote-editor-ask', device: name } }
        }),
      onChanged: () =>
        services.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'remote-editor-asks' } }
        })
    })
    asks.start()
    // A device that is revoked, or loses Works on threads, loses its waiting ask too.
    this.disposers.add(rt.identity.onRosterChanged(() => void asks.reconcile().catch(() => undefined)))
    services.editorAsks = asks
    this.editorAsks = asks
    this.disposers.add(() => {
      if (services.editorAsks === asks) services.editorAsks = undefined
      asks.close()
    })
    // The first editor connection a device opens here is shell access: a desktop notification in the windows of
    // this computer (none, for a computer with no window, which has the `editor.open` row in the audit).
    this.disposers.add(
      net.onEditorFirstOpen((node) =>
        services.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: { kind: 'remote-editor', device: this.peers.nicknameOf(node) ?? deviceNameOf(rt.identity, node) }
          }
        })
      )
    )
    this.routes = routes
    this.staging = staging
    this.disposers.add(() => routes.close())
    for (const method of remoteListMethods({
      // Each device opens lists of its own, which carry only the bots it reaches.
      openLists: (context) => {
        const descriptor = this.threads.activate(readerListsKey(context.caller.node), context.caller.node)
        return { descriptor, head: this.threads.store.head(descriptor.id) }
      },
      chats: () => services.platform.chats
    }))
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // Files another device sends a bot ahead of its message: kept apart from the bot's files folder until one takes them,
    // and dropped once the device no longer reaches that bot (its level Off, left out of the bot's Devices, the bot gone,
    // the device blocked here or gone from the account), as a queued message of that device is (`offWithdraw`).
    const botStaging = new BotStaging({ folder: join(services.getProfileHomeDir(), 'bots', 'staging'), clock: this.clock })
    const stopStagingSweep = botStaging.start()
    const dropLostStaging = (): void => {
      const present = this.peers.accountDevices()
      botStaging.dropWhere(stagedFileLost({
        bots: services.personalBots?.botIds(),
        canReach: (botId, node) => reach.canReach(botId, node),
        blocked: (node) => rt.policy.isBlocked(node as NodeId),
        ...(present ? { present } : {})
      }))
    }
    const offStagingReach = reach.onChange(dropLostStaging)
    services.personalBots?.events.on('changed', dropLostStaging)
    this.disposers.add(() => {
      offStagingReach()
      services.personalBots?.events.off('changed', dropLostStaging)
      stopStagingSweep()
      botStaging.close()
    })
    // Watched on a stream of each view's own at Use, held at Full; a device that loses either loses its view and its
    // hold at once, as does every device of a bot that is gone.
    this.botViews = new LegacyBotBrowsers({
      source: () => (services.personalBots ? botBrowser : undefined),
      bot: (botId) => {
        const port = services.personalBots?.service
        if (!port) throw new Error('Bots are unavailable')
        port.get(botId)
      },
      reach,
      // A blocked device is Off here, as for its bot streams.
      blocked: (node) => rt.policy.isBlocked(node as NodeId)
    })
    const botViews = this.botViews
    const reconcileViews = (): void => botViews.reconcile()
    services.personalBots?.events.on('changed', reconcileViews)
    this.disposers.add(() => {
      services.personalBots?.events.off('changed', reconcileViews)
      botViews.close()
    })
    // The owner's personal bots, from a phone or another computer: their chats, asks and pause, and a new bot.
    for (const method of remoteBotMethods({
      browser: {
        ...botBrowser,
        input: async (threadId, tabId, version, input, signal) => {
          await botBrowser.input(threadId, tabId, version, input, signal)
        }
      },
      legacyBrowser: botViews,
      staging: botStaging,
      // A message's files sent with it: held where a thread call's large values are, each send bound to one bot's chat.
      sends: staging,
      // A memory export from another device goes in a folder here it could make a project, never in or above these.
      saveFolders: { homes: () => [services.getProfileHomeDir(), services.getHomeDir()] },
      // Each bot's applets, kept where its thread published them; read and saved only through a message of that bot.
      applets: services.applets,
      bots: () => services.personalBots?.service ?? undefined,
      // The device's own limit here: what a bot does with threads in a turn its message started is held to it.
      deviceLimit: botDeviceLimitFrom(rt.policy),
      // Which bots the calling device reaches; a bot it made stays within its reach, unless a choice was saved for it.
      // The same port bot turns use (`turnLimit`), for a computer a thread message names but that is not calling.
      reach: botReach,
      madeBy: keepMakerInReach(access, reach, (botId) => services.personalBots?.reachChanged(botId)),
      // About's Devices row from a device at Full: the same choice this computer's own About sets.
      devices: {
        store: access,
        devices: () => botReach.devices(),
        // The account's devices whether connected now or not: a choice sent from another device may name only these.
        known: () => this.peers.accountDevices(),
        changed: (botId) => services.personalBots?.reachChanged(botId),
        // Make private from a device closes the bot to offered messages here (`offers: false`); a device never opens it.
        offers: services.botOfferAccess
      },
      // The bots feed and one bot's chat, read by the device that opened them alone.
      openStream: async (reader, stream, caller) => {
        if (stream.kind === 'bots') feedCallers.set(reader, caller)
        const spec: PrivateSpec = { reader, kind: stream.kind, subject: stream.kind === 'bot' ? stream.botId : '' }
        const descriptor = this.threads.openPrivate(spec)
        return { descriptor, head: this.threads.store.head(descriptor.id), kind: stream.kind, subject: privateRecordSubject(spec) }
      }
    }))
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // A device that no longer reaches a bot (its level set to Off, left out of the bot's Devices, blocked here or gone
    // from the account, the bot deleted or kept to this computer) loses that bot's chat at once on both transports, and
    // its whole feed with Off; the feed itself drops a bot it no longer reaches.
    const endLostBotStreams = (): void => {
      if (this.stopped) return
      const bots = services.personalBots?.botIds() ?? []
      // A deleted bot's chat ends as a stream that is not there; one the device lost ends as one it may not read.
      const deleted = this.threads.closePrivate({ kind: 'bot', where: (spec) => !bots.includes(spec.subject) })
      const refused = this.threads.closePrivate({ kinds: BOT_STREAM_KINDS, where: (spec) => !botStreamReadable(spec) })
      for (const stream of deleted) void this.track(this.peers.failStream(stream, 'stream_unknown')).catch(() => undefined)
      for (const stream of refused) void this.track(this.peers.failStream(stream, 'forbidden')).catch(() => undefined)
    }
    // What another device follows here live. It is asked before every batch whether the device may still read it, and
    // everything open is asked again the moment an access, a bot's reach or the bots themselves change.
    const views = new LiveViews({
      source: liveSources(services, rt.policy),
      admit: async (subject, reader) => {
        if (subject.kind === 'terminal') await routes.admitTerminalView(reader, subject)
      }
    })
    this.views = views
    this.admitLiveView = (caller, subject) => {
      if (!isBotLiveKind(subject.kind)) return routes.admitLiveView(caller, subject)
      if (subject.kind === 'bots') feedCallers.set(caller.node, caller)
      if (subject.kind === 'bot' && !services.personalBots?.botIds().includes(subject.botId!))
        throw new NetError('stream_unknown', 'This bot is gone.')
      if (!botStreamReadable({ reader: caller.node, kind: subject.kind as 'bots' | 'bot', subject: subject.botId ?? '' }))
        throw new NetError('forbidden')
    }
    const recheckViews = (): void => views.recheck()
    services.personalBots?.events.on('changed', recheckViews)
    const offViews = [reach.onChange(recheckViews), rt.policy.onChange(recheckViews), net.onWorkOnThreadsOff(recheckViews)]
    this.disposers.add(() => {
      for (const off of offViews) off()
      services.personalBots?.events.off('changed', recheckViews)
      views.close()
    })
    const offLostReach = reach.onChange(endLostBotStreams)
    const botEvents = services.personalBots?.events
    botEvents?.on('changed', endLostBotStreams)
    this.disposers.add(() => {
      offLostReach()
      botEvents?.off('changed', endLostBotStreams)
    })
    this.hub = new BridgeHub({
      db: rt.db,
      identity: rt.identity,
      keys: rt.keys,
      store: this.threads.store,
      clock: this.clock,
      session: (node) => net.session(node),
      client: (node) => this.peers.client(node),
      engine: {
        isEngine: (node) => this.peers.isEngine(node),
        // Through the one call path: the computer's status gates the request, and an error on the way is told as
        // a routed call's is.
        reach: (node, signal) => this.router.client.reach(node, signal),
        explain: (error, node, method) => this.router.client.explain(error, node, method),
        versions: (node) => this.router.client.versionsOrRefusal(node),
        bind: (stream, node) => this.peers.bind(stream, node),
        verifyStream: (stream) => this.peers.verifyStream(stream),
        resolveResult: (value, client, target, rpc, method, signal) =>
          this.artifacts.resolveRouted(value, client, target, rpc, method, signal, this.peers)
      },
      resolveResult: (...args) => this.artifacts.resolveResult(...args)
    })
    // The copies of other computers' threads and lists on disk are tidied once the Bridge has started, in the
    // background (`BridgeHub.tidyCopies`): a start never waits for it.
    const tidy = setTimeout(
      () =>
        void this.track(
          this.hub.tidyCopies().catch((error: unknown) => {
            console.warn('[net] the copies of other computers could not be tidied', {
              code:
                error instanceof NetError
                  ? error.code
                  : error instanceof Error
                    ? error.name
                    : 'internal'
            })
            return 0
          })
        ),
      copyLimits().sweepDelayMs
    )
    tidy.unref?.()
    this.disposers.add(() => clearTimeout(tidy))
    this.router = new ThreadRouter({
      services,
      net,
      peers: this.peers,
      enabled: () => this.bridgeOn(),
      hub: this.hub,
      signal: this.routerStop.signal,
      resolveArtifact: (node, session, value, rpc, method, signal) =>
        this.artifacts.resolveRouted(
          value,
          session,
          node,
          rpc,
          method,
          signal,
          this.peers.isEngine(node) ? this.peers : undefined
        )
    })
    services.threadRouter = this.router
    this.disposers.add(() => {
      if (services.threadRouter === this.router) services.threadRouter = undefined
      this.router.close()
    })
    // The threads, projects and statuses of the other computers, merged into this computer's lists (behind the same flag).
    this.lists = new MergedLists({
      services,
      hub: this.hub,
      client: this.router.client,
      store: rt.remoteLists,
      alternateRoutes: eligible => this.peers.alternateRoutes(eligible),
      self: () => rt.identity.self()?.node,
      computers: () => this.router.pairedComputers(),
      online: (node) => this.router.isOnline(node),
      cutOff: (node) => !!this.router.cutOff(node),
      enabled: () => this.router.enabled(),
      clock: this.clock,
      // A thread a bot here started there names the bot, and its status changes reach the bot's header and list.
      botOf: (threadId) => services.personalBots?.botOf(threadId),
      // A row whose launcher no longer names a bot (its chat was reset) names the bot this computer recorded launching it:
      // the bot its first message was sent as, else the bot whose turn ran the launch (a launch to a computer that takes
      // no bot in the message keeps none in its record).
      launchedBotOf: (node, threadId) => launchRecordBot(services.runEngine.remoteLaunches.getByRemoteThread(node, threadId), (runId) => services.personalBots?.botOfRun(runId)),
      botRowsChanged: (rows) => {
        // After the lists took the change, so the bot reads the rows and statuses as they are now; by the bot the row
        // names, which is the launcher's bot, or the recorded one once the launcher is no longer a bot's.
        setImmediate(() => {
          for (const { launcherThreadId, botId } of rows) {
            try { services.personalBots?.launchedThreadChanged(launcherThreadId, undefined, botId) } catch { /* a status never fails the lists */ }
          }
        })
      }
    })
    this.router.setLists(this.lists)
    services.remoteLists = this.lists
    // An agent may start a subagent on another of the user's computers through the router's client (issue #469).
    const computersPort = remoteComputersPort({
      services,
      client: this.router.client,
      // One-way computers too (status `not_used`): `computer_list` leaves them out, and an agent that names one is told why.
      computers: () => (this.router.enabled() ? this.router.pairedComputers({ notUsed: true }) : undefined),
      status: (node) => this.router.statusOf(node),
      self: () => rt.identity.self()?.node,
      about: (node) => this.peers.about(node)
    })
    services.orchestrator.setRemoteComputers(computersPort)
    this.disposers.add(() => services.orchestrator.setRemoteComputers(undefined))
    // The Automations page lists the other computers' automations too (each stays stored and run where it is).
    const automations = new RemoteAutomations({
      client: this.router.client,
      computers: () => this.router.pairedComputers(),
      online: (node) => this.router.isOnline(node),
      enabled: () => this.router.enabled(),
      self: () => rt.identity.self()?.node,
      cacheFile: join(services.getProfileHomeDir(), 'automations', 'other-computers.json'),
      clock: this.clock
    })
    services.remoteAutomations = automations
    this.disposers.add(() => {
      if (services.remoteAutomations === automations) services.remoteAutomations = undefined
    })
    // This computer's own threads go to the front of a group in front of the other computers' rows too.
    const floor = (projectId: string | undefined): number | undefined => this.lists.frontFloor(projectId)
    services.threads.remoteFloor = floor
    // A device this computer blocks (or unblocks), connects or disconnects, is dropped from (or read into) the lists at
    // once, cached rows and all.
    const offPolicy = rt.policy.onChange(() => void this.lists.reconcile())
    const offConnections = rt.connections.onChange(() => void this.lists.reconcile())
    this.lists.start()
    // The bots of the other computers: each one's bots feed, kept with a copy on disk for when it is out of reach. Its
    // first look runs in the background; the copy is opened then, never on a start.
    // Their notifications follow each feed's live changes, unless the bot is muted or hidden here.
    this.remoteTellings = new RemoteBotTellings({
      emit: (telling) => services.events.emit({ channel: 'protocol:event', data: { type: 'bots.tell', data: telling } }),
      quiet: (ref) => {
        const marks = services.botMarks.get(ref)
        return marks.muted === true || marks.hidden === true
      },
      sounds: () => services.personalBots?.tellings.sounds,
      cached: (node, botId) => this.remoteBots.chats.messages(node, botId),
      messages: async (node, botId, limit) => {
        const page = await this.router.client.callBot(node, 'bots.chat.list', { botId, limit }, { write: false, signal: AbortSignal.timeout(10_000) })
        const messages = (page as { messages?: unknown } | null)?.messages
        return Array.isArray(messages) ? (messages as RemoteBotMessage[]) : []
      },
      clock: this.clock
    })
    this.remoteTellings.attach(services.tellingWindows)
    // The pictures and files their chats show, copied here a page at a time when a window first shows them.
    const remoteBotFiles = new RemoteBotFiles({
      folder: join(services.getProfileHomeDir(), 'bots', 'remote-files'),
      read: async (node, botId, path, offset, signal, ask) =>
        (await this.router.client.callBot(node, 'bots.chat.file', { botId, path, ...(offset ? { offset } : {}), ...(ask?.width ? { width: ask.width } : {}), ...(ask?.describe ? { describe: true } : {}) }, { write: false, ...(signal ? { signal } : {}) })) as RemoteFilePage,
      // A computer from before version 2 refuses `width` and `describe`: they go only to one that says it takes them.
      pictures: async (node) => ((await this.router.client.botVersions(node))?.['bots.chat.file'] ?? 1) >= BOT_FILE_PICTURES_VERSION,
      // A picture from the web a message shows, for its copy here by its hash; drawn smaller only by a computer that draws.
      readWeb: async (node, botId, messageId, src, offset, signal, width) => {
        const draws = width !== undefined && ((await this.router.client.botVersions(node))?.['bots.chat.webPicture'] ?? 1) >= BOT_FILE_PICTURES_VERSION
        return (await this.router.client.callBot(node, 'bots.chat.webPicture', { botId, messageId, src, ...(offset ? { offset } : {}), ...(draws ? { width } : {}) }, { write: false, ...(signal ? { signal } : {}) })) as RemoteWebPiece
      },
      enabled: () => this.bridgeOn()
    })
    // Their applets, read from the bot's computer when a window opens one, with a copy kept here for when it is away.
    const remoteBotApplets = new RemoteBotApplets({
      folder: join(services.getProfileHomeDir(), 'bots', 'remote-applets'),
      call: (node, method, params, { write, signal }) => this.router.client.callBot(node, method, params, { write, ...(signal ? { signal } : {}) }),
      enabled: () => this.bridgeOn()
    })
    this.remoteBots = new RemoteBotRegistry({
      alternateRoutes: eligible => this.peers.alternateRoutes(eligible),
      hub: this.hub,
      client: this.router.client,
      store: new SqliteRemoteBots(join(services.getProfileHomeDir(), 'bots', REMOTE_BOTS_DB), this.clock),
      marks: services.botMarks,
      files: remoteBotFiles,
      applets: remoteBotApplets,
      tellings: this.remoteTellings,
      // While the engine is still starting (or the roster can't be read) the computers are not known: none is forgotten.
      // With the engine on and the v1 roster unreadable, the v1 devices are neither listed nor forgotten.
      computers: () => {
        const known = this.peers.botComputers()
        if (!known) return undefined
        return { computers: known.computers, ...(known.v1Unknown ? { unsure: (node: NodeId) => !this.peers.isEngine(node) } : {}) }
      },
      online: (node) => this.router.isOnline(node),
      enabled: () => this.bridgeOn(),
      clock: this.clock
    })
    const offBotPolicy = rt.policy.onChange(() => void this.remoteBots.reconcile())
    const offBotConnections = rt.connections.onChange(() => void this.remoteBots.reconcile())
    // An engine pairing removed or released: its bots go at once.
    const offBotPeers = this.peers.onChange(() => void this.remoteBots.reconcile())
    this.remoteBots.start()
    // A window's calls about those bots go to the computer each lives on, and their chats stream while shown.
    // Messages between two bots of other computers that this one reaches and that do not reach each other, carried on
    // over this computer's own links (`BotCarrier`, docs/bots.md "Carried by a device that reaches both").
    const carrier = new BotCarrier({
      registry: this.remoteBots,
      callBot: (node, method, params, options) => this.router.client.callBot(node, method, params, options),
      offers: async (node, method) => (await this.router.client.botVersions(node))?.[method] !== undefined,
      memory: () => services.personalBots?.carrierMemory(),
      // A chat of that bot open in a window shows the new mark at once (`bots.reach.list`, read again for `reach`).
      onMark: (node, botId) => services.events.emit({ channel: 'protocol:event', data: { type: 'bots.changed', data: { botId: qualifyId(node, botId), reach: true } } })
    })
    this.botRouter = new BotRouter({
      carried: (node, botId) => carrier.sent(node, botId),
      client: this.router.client,
      registry: this.remoteBots,
      files: remoteBotFiles,
      applets: remoteBotApplets,
      localBots: () => services.personalBots?.service,
      marks: services.botMarks,
      onTransferred: () => void this.remoteBots.reconcile(),
      blocked: (node) => rt.policy.isBlocked(node),
      offersClosed: (listener) => services.botOfferAccess.onClosed(listener),
      online: (node) => this.router.isOnline(node),
      name: (node) => this.router.computer(node).name,
      self: () => rt.identity.self()?.node,
      computerOf: (key) => services.netEngine?.nodeOfEndpoint(key),
      enabled: () => this.bridgeOn(),
      emit: (type, data) => services.events.emit({ channel: 'protocol:event', data: { type, data } }),
      onConnectionClosed: (listener) => services.domains?.onConnectionClosed(listener) ?? (() => undefined)
    })
    services.botRouter = this.botRouter
    // The bots here message those bots (`bot_list`, `bot_send`), each on its own computer, which checks this one's access.
    const otherBots = otherComputersBots({
      registry: this.remoteBots,
      callBot: (node, method, params, options) => this.router.client.callBot(node, method, params, options),
      offers: async (node, method) => (await this.router.client.botVersions(node))?.[method] !== undefined,
      version: async (node, method) => (await this.router.client.botVersions(node))?.[method],
      enabled: () => this.bridgeOn(),
      versionOf: (node) => (isId('node', node) ? this.peers.about(node as NodeId)?.version : undefined)
    })
    services.otherComputersBots = otherBots
    // Replies and tags that bots of those computers keep waiting for this one, pulled here: that computer never calls
    // this one for them, so a bot's Devices list stays the only way in (`botOutbox.ts`).
    const outbox = new RemoteBotOutbox({
      registry: this.remoteBots,
      callBot: (node, method, params, options) => this.router.client.callBot(node, method, params, options),
      receive: (input) => services.personalBots?.receiveOutboxItem(input),
      carrier,
      enabled: () => this.bridgeOn()
    })
    outbox.start()
    // A device's name for a bot's words about it (an offer names the computer it is for); never its id.
    const deviceName = (node: string): string | undefined => (isId('node', node) ? this.peers.name(node as NodeId, '') || undefined : undefined)
    services.deviceName = deviceName
    // The windows list those bots beside this computer's own: a feed that arrived, a computer that went or came back,
    // a bot lost, each has them read the list again (`bots.remote.list`).
    const offBotRows = this.remoteBots.onChange(() =>
      services.events.emit({ channel: 'protocol:event', data: { type: 'bots.changed', data: { remote: true } } })
    )
    this.disposers.add(() => {
      outbox.close()
      offBotRows()
      if (services.botRouter === this.botRouter) services.botRouter = undefined
      if (services.otherComputersBots === otherBots) services.otherComputersBots = undefined
      if (services.deviceName === deviceName) services.deviceName = undefined
      offBotPolicy()
      offBotConnections()
      offBotPeers()
      this.botRouter.close()
      this.remoteBots.close()
      this.remoteTellings.close()
    })
    this.disposers.add(() => {
      offPolicy()
      offConnections()
      if (services.threads.remoteFloor === floor) services.threads.remoteFloor = undefined
      if (services.remoteLists === this.lists) services.remoteLists = undefined
      this.lists.close()
    })
    this.artifacts = new BridgeArtifacts({
      db: rt.db,
      identity: rt.identity,
      keys: rt.keys,
      store: this.threads.store,
      blobs: rt.blobs,
      rpc: rt.rpc,
      clock: this.clock,
      fallback: new NodeStreamAuthority(
        rt.identity,
        this.threads.store,
        rt.blobs,
        this.clock,
        // The private streams this computer opens are read by the one computer each is bound to.
        this.threads
      ),
      ownsRequest: (...args) => this.hub.ownsRequest(...args),
      canonicalRequest: (...args) => this.hub.canonicalRequest(...args),
      onPublished: (stream, record) => {
        void this.track(this.peers.publish(stream, record))
      }
    })
    const concrete =
      options.dispatchRuntime ??
      mmsDispatchRuntime({
        profileId: services.profileId,
        orchestrator: services.orchestrator,
        resolveAgent: async (id) => {
          const domain = await services.platform.agentDomain('agentDefinitions.publish', { id })
          const definition = domain.resolver.resolve({ definitionId: id })
          // There is no durable target-owner approval surface for Dispatch yet.
          // Reject that configuration before model/worktree effects.
          if (
            definition.settings.approval.policy === 'always' ||
            definition.settings.context.selectedFiles.length
          )
            throw new NetError('profile_unsupported')
          return definition
        },
        approveToolRequest: async () => {
          throw new NetError('profile_unsupported')
        }
      })
    this.dispatch = new DispatchService({
      db: rt.db,
      identity: rt.identity,
      installationHome: services.getHomeDir(),
      profileHome: services.getProfileHomeDir(),
      profileId: services.profileId,
      threads: services.threads,
      worktreeEnded: () => services.storageCleanup?.sweepDeletedSoon(),
      runtime: {
        resolveAgent: (agent) => concrete.resolveAgent(agent),
        run: (request) => this.track(concrete.run(request))
      },
      artifacts: {
        readInput: async (ref, context) => this.artifacts.input(ref, context, 'bridge.dispatch'),
        prepareResult: async (bytes, context) =>
          this.artifacts.preparePublication(
            bytes,
            'application/x-git-bundle',
            context,
            'bridge.dispatch'
          )
      }
    })
    rt.rpc.register({
      method: 'bridge.dispatch',
      family: 'bridge',
      capability: 'write',
      mutating: true,
      uploadEnabled: true,
      validate: (value) => validateHubParams('bridge.dispatch', value),
      handle: (value, context) => {
        if (!context.execution) throw new NetError('bad_request')
        return this.track(this.dispatch.run(value, context, context.execution))
      }
    })
    this.archives = new SpaceArchiveService({
      spaces: this.spaces,
      bots: this.bots,
      net,
      unscopedActive: () =>
        this.tasks.size + this.currentIdentity.activeCount() + this.hub.activeCount()
    })
    this.domain = this.spaces.composition(this.artifacts)
  }

  composition(): NetDomainComposition {
    const session = this.domain.session!
    return {
      ...this.domain,
      store: this.threads.store,
      latestDeltas: (stream) => this.peers.latestDeltas(stream),
      privateStreams: {
        access: (stream) => this.threads.privateAccess(stream),
        close: (filter) => {
          // The network layer ends what it closes on its own sessions only (a block, a disconnect). A bot stream also
          // goes to engine pairings, which a block below Full control does not stop serving: it ends there too, as
          // one the device may no longer read, so nothing waits on a stream that was closed under it.
          const bots =
            filter?.kind === undefined || isBotStreamKind(filter.kind)
              ? this.threads.closePrivate({ ...filter, kinds: BOT_STREAM_KINDS })
              : []
          for (const stream of bots) void this.track(this.peers.failStream(stream, 'forbidden')).catch(() => undefined)
          return [...bots, ...this.threads.closePrivate(filter)]
        },
        release: (granted) => {
          // Everything held for a computer: its streams, the results it waits for and the values it staged.
          const nodes = new Set([
            ...this.threads.privateReaders(),
            ...this.routes.pages.callers(),
            ...this.staging.callers()
          ])
          const closed: StreamId[] = []
          // Engine pairings are never on the v1 roster: one that is serving keeps what it holds.
          const keeps = granted && ((node: NodeId) => granted(node) || this.peers.serving(node))
          for (const node of nodes) {
            // A device's bot streams are not thread work: they stay while it still reaches the bots (bot level, the
            // bots' Devices), with thread sharing off or its "Works on threads" gone (`endLostBotStreams`).
            closed.push(...this.threads.closePrivate({ reader: node, kinds: BOT_STREAM_KINDS, where: (spec) => !this.botStreamReadable(spec) }))
            if (keeps?.(node)) continue
            closed.push(...this.threads.closePrivate({ reader: node, kinds: ROUTED_STREAM_KINDS }))
            this.routes.pages.dropCaller(node)
            this.staging.dropCaller(node)
          }
          // The shells they opened here end with the permission that opened them: the owner's switch going off
          // (no `granted`) or a computer losing "Works on threads" (or being revoked).
          if (keeps) this.routes.terminals.endExcept('access_lost', keeps)
          else this.routes.terminals.end('setting_off')
          return closed
        }
      },
      session: {
        ...session,
        capabilities: [
          ...new Set([
            ...(session.capabilities ?? []),
            'streams.v1' as const,
            'blobs.v1' as const,
            'rpc.v1' as const,
            'presence.v1' as const
          ])
        ],
        spaceIdentity: this.currentIdentity.source,
        verifyPresence: (message, peer) => {
          this.preparePresence(message, peer)
          return false
        },
        retainRosterEvidence: (signed, peer) => {
          const self = this.options.runtime.identity.self(),
            roster = parseProtocolJson(Buffer.from(signed.payload, 'base64url')) as Roster
          if (self && roster.owner === self.user) {
            this.options.runtime.identity.verifySigned<Roster>(
              signed,
              this.options.runtime.identity.pinnedRootKey(self.user)!
            )
            this.spaces.evidence.retain(signed)
          } else session.retainRosterEvidence?.(signed, peer)
          this.currentIdentity.observeHistoryRoster(signed)
        },
        canReceive: (descriptor, peer) => {
          if (descriptor.kind.startsWith('space.') ? !this.options.net.v1On() : !this.bridgeOn())
            return false
          if (descriptor.kind.startsWith('space.')) return session.canReceive!(descriptor, peer)
          return descriptor.kind === 'node.artifact'
            ? this.artifacts.canReceive(descriptor, peer)
            : this.hub.canReceive(descriptor, peer)
        },
        verifyRecord: (record, descriptor, snapshot) => {
          if (descriptor.kind.startsWith('space.'))
            session.verifyRecord?.(record, descriptor, snapshot)
          else if (descriptor.kind === 'node.artifact')
            this.artifacts.verifyRecord(record, descriptor)
          else this.hub.verifyRecord(record, descriptor)
        }
      },
      onSessionOpened: (session: SyncSession) => {
        if (
          !this.stopped &&
          this.bridgeOn() &&
          session.peer.user === this.options.runtime.identity.self()?.user
        ) {
          const node = session.peer.node
          void this.track(
            this.hub
              .reconnect(node)
              .catch(() => undefined)
              .then(() => {
                this.router.nodeOnline(node)
                this.lists.nodeOnline(node)
                this.remoteBots.nodeOnline(node)
              })
          )
        }
      },
      onSessionClosed: (session: SyncSession) => {
        if (this.stopped) return
        try {
          this.lists.nodeOffline(session.peer.node)
          this.remoteBots.nodeOffline(session.peer.node)
        } catch {
          // The session never authenticated: it never listed anything.
        }
      },
      onActivated: () => {
        this.bots.activate()
        this.spaces.local.resume()
        this.activateBridge()
      },
      beginDisable: () => this.beginDisable(),
      close: () => this.close(),
      activeCount: () => this.activeCount()
    }
  }

  /** Bridge runs over the network engine or the profile’s v1 transport. */
  bridgeOn(): boolean {
    return this.options.net.v1On() || this.peers.engineOn()
  }
  /** Bridge's start once it is on (v1's activation or the engine's start); runs once per runtime. */
  activateBridge(): void {
    if (this.activated || this.stopped || !this.bridgeOn()) return
    this.activated = true
    // A device blocked while Bridge was off, or before a restart, is cleaned up after now.
    this.routes.cleanUpBlockedDevices()
    void this.track(this.dispatch.recover())
  }
  /** An engine pairing's client is ready: the Hub reattaches, then the router and the lists hear of it. */
  peerOnline(node: NodeId): void {
    if (this.stopped || !this.bridgeOn()) return
    void this.track(
      this.hub
        .reconnect(node)
        .catch(() => undefined)
        .then(() => {
          this.router.nodeOnline(node)
          this.lists.nodeOnline(node)
          this.remoteBots.nodeOnline(node)
          this.peers.changed()
        })
    )
  }
  /** An engine pairing's last client closed. */
  peerOffline(node: NodeId): void {
    if (this.stopped) return
    this.lists.nodeOffline(node)
    this.remoteBots.nodeOffline(node)
    this.peers.changed()
  }
  /**
   * The bytes of a value another device sends with a message (`stage.put` on the bulk lane), checked like the call that
   * opened its send: refused before the first byte and before each one after, once that device may not make it. A
   * thread call's values pass `routed.send.open`'s access; a bot message's files pass the bot gate of `bots.send.open`
   * (the device's bot level here, and that bot within its reach), so a device that lost the bot writes nothing more.
   */
  stagedWrite(
    caller: RpcCaller,
    request: { stage: string; offset: number; bytes: number },
    events: { held(received: number): void; failed(error: unknown): void }
  ): StagedWrite {
    if (this.stopped) throw new NetError('cancelled')
    const rpc = this.options.runtime.rpc
    const method = this.staging.sendMethodOf(request.stage)
    const botId = method === undefined ? undefined : botOfSendMethod(method)
    const allowed =
      botId === undefined
        ? (): void => void rpc.authorizedMethod(routedNetMethod('send.open'), caller)
        : (): void => {
            const opened = rpc.authorizedMethod('bots.send.open', caller)
            // The method's own gate, as a call of it naming this bot passes it.
            const context: RpcContext = { id: newId('rpc'), caller, signal: new AbortController().signal, deadlineAt: this.clock.now(), progress: () => undefined }
            opened.authorize?.({ botId }, context)
          }
    return this.staging.beginWrite(caller.node, request.stage, request.offset, request.bytes, allowed, events)
  }

  /**
   * The whole of a paged reply held here for `caller`, read on the bulk lane (`mousse.blob` `{ t: 'reply' }`): checked
   * like `routed.page`, the call it stands in for, so a device that may no longer read pages here reads nothing.
   */
  heldReply(caller: RpcCaller, id: string): HeldReplyRead | undefined {
    const allowed = (): void => {
      if (this.stopped) throw new NetError('cancelled')
      this.options.runtime.rpc.authorizedMethod(routedNetMethod('page'), caller)
    }
    allowed()
    const read = this.routes.pages.read(caller.node, id)
    if (!read) return undefined
    return {
      bytes: read.bytes,
      check: () => {
        allowed()
        if (!read.held())
          throw new NetError('stream_unknown', 'That result is no longer held. Ask for it again.', { details: { reason: 'reply_expired' } })
      },
      release: read.release
    }
  }

  /** Whole bot-file reads under way, per caller (`botFile`). */
  private readonly botFileReads = new Map<NodeId, number>()

  /**
   * A bot's file read whole on the bulk lane (`mousse.blob` `{ t: 'botFile' }`): checked like `bots.chat.file`, the call
   * it stands in for (its device gate, its parameters, its bot gate, and a shown picture's message), and checked again
   * before each chunk, so a device blocked or taken off the bot meanwhile reads nothing more. A caller has at most
   * `BOT_FILE_BLOB_READS_PER_CALLER` under way; one more is refused busy (it reads in pages).
   */
  async botFile(caller: RpcCaller, request: { botId: string; path: string }): Promise<BotFileRead> {
    const params = { botId: request.botId, path: request.path }
    const allowed = async (): Promise<void> => {
      if (this.stopped) throw new NetError('cancelled')
      const method = this.options.runtime.rpc.authorizedMethod('bots.chat.file', caller)
      method.validate?.(params)
      const context: RpcContext = { id: newId('rpc'), caller, signal: new AbortController().signal, deadlineAt: this.clock.now(), progress: () => undefined }
      await method.authorize?.(params, context)
    }
    await allowed()
    const bots = this.options.services.personalBots?.service
    if (!bots) throw new NetError('conflict', 'Bots are unavailable on this computer.')
    const under = this.botFileReads.get(caller.node) ?? 0
    if (under >= BOT_FILE_BLOB_READS_PER_CALLER)
      throw busyError({ limit: 'botFileReadsPerCaller', value: BOT_FILE_BLOB_READS_PER_CALLER, side: 'this_computer' })
    this.botFileReads.set(caller.node, under + 1)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      const left = (this.botFileReads.get(caller.node) ?? 1) - 1
      if (left > 0) this.botFileReads.set(caller.node, left)
      else this.botFileReads.delete(caller.node)
    }
    let opened: Awaited<ReturnType<typeof openRemoteBotFile>>
    try {
      opened = await openRemoteBotFile(bots, request.botId, request.path)
    } catch (error) {
      release()
      throw error
    }
    const { file, recheck } = opened
    return {
      bytes: file.size,
      mime: file.mime,
      name: file.name,
      read: (at, length) => file.read(at, length),
      check: async () => {
        await allowed()
        recheck()
      },
      release: async () => {
        release()
        await file.close()
      }
    }
  }

  /** Follows `subject` live for `caller` on `channel`; `current` throws once the connection is no longer the caller's. */
  openView(caller: RpcCaller, channel: Channel, subject: LiveSubject, after: LivePosition | undefined, current: () => void): Promise<void> {
    return this.views.open(subject, caller.node, channel, after, () => {
      if (this.stopped) throw new NetError('peer_offline')
      current()
      this.admitLiveView(caller, subject)
    })
  }

  /** Everything held here for one computer ends: its live views, pages, staged values and terminals. */
  releaseNode(node: NodeId): void {
    if (this.stopped) return
    this.threads.closePrivate({ reader: node })
    this.views.recheck()
    this.routes.pages.dropCaller(node)
    this.staging.dropCaller(node)
    this.routes.terminals.endExcept('access_lost', (other) => other !== node)
    // Its views of the bots' and threads' browsers, and the tabs it took over.
    this.botViews.releaseNode(node)
    this.threadViews.releaseNode(node)
    this.peers.changed()
  }

  onClose(dispose: () => void | Promise<void>): () => void {
    if (this.stopped) throw new NetError('cancelled')
    this.disposers.add(dispose)
    return () => this.disposers.delete(dispose)
  }
  activeCount(): number {
    return (
      this.archives.activeCount() +
      this.tasks.size +
      this.hub.activeCount() +
      this.bots.activeCount() +
      this.currentIdentity.activeCount() +
      (this.domain.activeCount?.() ?? 0)
    )
  }
  /** Answers the Devices screen of this computer's windows (`bridge.activity`, `bridge.clearDeviceRules`, `bridge.messageSenders`). */
  activityAbout<M extends BridgeActivityMethod>(method: M, value: unknown): unknown {
    if (this.stopped) throw new NetError('cancelled')
    const params = validateActivityParams(method, value)
    const sources = {
      services: this.options.services,
      runtime: this.options.runtime,
      now: this.clock.now(),
      name: (node: NodeId) => this.peers.name(node, 'another computer')
    }
    if (method === 'bridge.activity')
      return deviceActivityOf(sources, (params as BridgeActivityParams['bridge.activity']).node)
    if (method === 'bridge.clearDeviceRules')
      return clearDeviceRules(sources, params as BridgeActivityParams['bridge.clearDeviceRules'])
    if (method === 'bridge.editorAsks') return { asks: this.editorAsks.pending() }
    if (method === 'bridge.editorAsk.answer') {
      const answer = params as BridgeActivityParams['bridge.editorAsk.answer']
      return this.track(this.editorAsks.answer(answer.node, answer.allow))
    }
    return messageSendersOf(sources, (params as BridgeActivityParams['bridge.messageSenders']).threadId)
  }
  /** Trusted local connection producers retain profile ownership while draining. */
  ownDrain<T>(work: Promise<T>): Promise<T> {
    return this.track(work)
  }
  private track<T>(work: Promise<T>): Promise<T> {
    this.tasks.add(work)
    void work.then(
      () => this.tasks.delete(work),
      () => this.tasks.delete(work)
    )
    return work
  }
  beginDisable(): void {
    if (this.stopped) return
    this.stopped = true
    // Calls waiting on another computer end, so the profile can drain.
    this.routerStop.abort()
    this.lists.close()
    this.remote.close()
    this.options.services.speechRelay.close()
    this.hub.close()
    this.threads.close()
    this.spaces.beginDisable()
    this.disableDrains = [this.archives.close(), this.bots.close()]
    for (const work of this.disableDrains) void work.catch(() => {})
    this.currentIdentity.close()
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.beginDisable()
    const disableDrains = this.disableDrains.splice(0)
    const drains = disableDrains.length ? disableDrains : [this.archives.close(), this.bots.close()]
    for (const work of drains) void work.catch(() => {})
    const disposals = [...this.disposers].map((dispose) => {
      try {
        return Promise.resolve(dispose())
      } catch (error) {
        return Promise.reject(error)
      }
    })
    this.disposers.clear()
    this.remote.close()
    this.hub.close()
    this.threads.close()
    this.closing = (async () => {
      await Promise.allSettled(disposals)
      await this.hub.drain()
      await Promise.all(drains)
      this.currentIdentity.close()
      while (this.tasks.size) await Promise.allSettled([...this.tasks])
      await this.dispatch.drainCleanup()
      await this.spaces.close()
    })()
    const closing = this.closing
    void closing.catch(() => {
      if (this.closing === closing) this.closing = undefined
    })
    return this.closing
  }

  private preparePresence(message: PresenceMessage, peer: SyncSession['peer']): void {
    if (this.stopped || !this.options.net.v1On()) return
    const descriptor = this.spaces.store.getStream(message.stream)
    if (descriptor?.kind !== 'space.channel' || !descriptor.space) return
    const bytes = canonicalJson({ message, peer }).byteLength,
      key = `${message.stream}/${message.subject}`,
      old = this.presenceJobs.get(key)
    if (
      bytes > 8192 ||
      this.presenceBytes - (old?.bytes ?? 0) + bytes > 64 * 1024 ||
      (!old && this.presenceJobs.size >= 32)
    )
      return
    if (old && message.counter <= old.message.counter) return
    const captured = { message: structuredClone(message), peer: structuredClone(peer), bytes }
    this.presenceBytes += bytes - (old?.bytes ?? 0)
    if (old) {
      Object.assign(old, captured)
      return
    }
    this.presenceJobs.set(key, captured)
    const work = (async () => {
      await this.currentIdentity.preparePresence(descriptor.space!, message.subject as BotId)
      if (this.stopped) return
      // The receiver rechecks current membership, original subject signature,
      // actual source placement and counter only once after authority proof.
      const latest = captured.message,
        source = captured.peer
      if (this.bots.receivePresence(latest, source)) {
        this.currentIdentity.recordVerifiedPresence(latest)
        if (
          this.spaces.store.getStream(latest.stream)?.authority ===
            this.options.runtime.identity.self()?.node &&
          source.node !== this.options.runtime.identity.self()?.node
        )
          await this.options.net.publishPresence(latest, source.node)
      }
    })().finally(() => {
      if (this.presenceJobs.get(key) === captured) {
        this.presenceJobs.delete(key)
        this.presenceBytes -= captured.bytes
      }
    })
    void this.track(work).catch(() => {})
  }
}
