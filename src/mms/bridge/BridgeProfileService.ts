import { join } from 'node:path'
import { accessPresetOf } from '../../shared/net/accessPresets'
import { readStarter, type Starter } from '../../shared/accessByPerson'
import { revokePerson } from '../access/revokePerson'
import { workExit, type WorkExit } from '../access/workExit'
import type { MmsProfileServices } from '../MmsProfileServices'
import type { NetDomainComposition, NetRuntime, NetService } from '../net/NetService'
import type { Clock, RpcCaller, RpcContext } from '../net/contracts'
import { systemClock } from '../net/clock'
import { dropRetiredLater } from '../net/store/retired'
import {
  NetError,
  isId,
  newId,
  type NodeId
} from '../../shared/net'
import type { BotLevel } from '../../shared/net/local'
import { BridgeArtifacts } from './artifacts'
import { remoteComputersPort } from './routed/remoteComputers'
import { BridgeHub } from './hub'
import { validateHubParams } from './hub/validation'
import { MmsRemoteBackend, RemoteApi } from './remote'
import { botTurnLimit, createBotReach, keepMakerInReach } from './remote/botReach'
import { otherComputersBots } from './routed/otherComputersBots'
import { RemoteBotOutbox } from './routed/RemoteBotOutbox'
import { BotCarrier } from './routed/BotCarrier'
import { qualifyId } from '../../shared/threadRef'
import { LegacyBotBrowsers, LegacyThreadBrowsers, type LegacyBotBrowserSource } from './remote/legacyBotBrowser'
import type { BotReachPort } from '../protocol/botReachPort'
import type { BotDeviceChoice } from '../../shared/bots/personal/deviceAccess'
import { botDeviceLimitFrom, botOfSendMethod, openRemoteBotFile, remoteBotMethods } from './remote/RemoteBots'
import { BotStaging, stagedFileLost } from './remote/botStaging'
import { cleanDeviceName } from '../../shared/bridge/editorAsk'
import { voiceLearningRemoteMethods } from '../voiceLearning/methods'
import { phoneSpeechMethods } from './remote/speech'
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
import { RoutedStaging } from './routed/staging'
import { routedNetMethod } from '../../shared/bridge/routed'
import { isBotLiveKind, type LivePosition, type LiveSubject } from '../../shared/bridge/live'
import type { Channel } from '../netEngine/session/transport'
import { LiveViews } from './live/LiveViews'
import { terminalOwnerBot } from '../../shared/bots/personal/terminal'
import type { PtyUse } from '../terminals/PtyManager'
import { liveSources } from './live/sources'
import type { BotFileRead, HeldReplyRead, StagedWrite } from '../netEngine/session/host'
import { DeviceRegistry } from '../netEngine/store'
import { busyError } from '../../shared/net/busy'
import { deviceLabelOf, deviceNameOf } from './routed/deviceName'
import { clearDeviceRules, deviceActivityOf, messageSendersOf, validateActivityParams } from './deviceActivity'
import type { BridgeActivityMethod, BridgeActivityParams } from '../../shared/bridge/deviceActivity'
import { BOT_FILE_BLOB_READS_PER_CALLER, BOT_FILE_PICTURES_VERSION } from '../../shared/bots/personal/remoteFiles'

/** Actual profile services own Bridge; no received DTO supplies a backend or path. */
export class BridgeProfileService {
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
  /** This computer's bots' browsers as the user's phones and other computers watch and use them (`mousse.botview`). */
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
  /** The one way out for the work done here. */
  private readonly exit: WorkExit
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly disposers = new Set<() => void | Promise<void>>()
  private stopped = false
  private activated = false
  private closing?: Promise<void>

  constructor(
    readonly options: {
      services: MmsProfileServices
      runtime: NetRuntime
      net: NetService
      clock?: Clock
      dispatchRuntime?: DispatchRuntime
      /** The profile's peer directory; without one only v1 is reached. */
      peers?: PeerDirectory
    }
  ) {
    const { services, runtime: rt, net } = options
    this.peers = options.peers ?? new PeerDirectory({ net, engine: () => undefined })
    // Which of the owner's devices reach which bot here, and what they may do with it: each bot's Devices (About) and
    // each device's access (Settings, Devices), both kept on this computer. Every path that shows a bot to another device asks it.
    const access = services.botDeviceAccess
    // Who last followed the bots here from each device, as the gate checked it: the feed's `grant` is that caller's check
    // now. A device that changes keys connects again and follows them again, so the one kept is its current one.
    const feedCallers = new Map<string, RpcCaller>()
    const grant = (node: string): BotLevel | undefined => {
      const caller = feedCallers.get(node)
      if (!caller) return undefined
      try {
        return net.botGrant(caller)
      } catch {
        // Not enrolled now: the feed says nothing of it.
        return undefined
      }
    }
    const reach = createBotReach({
      access: (botId) => access.get(botId).access,
      choices: () => access.choices(),
      level: (node) => rt.policy.get(node as NodeId).bots,
      owned: () => this.peers.membership(),
      devices: () => this.peers.accountDevices()?.filter((node) => !rt.policy.isBlocked(node)),
      grant,
      changes: [
        (listener) => access.onChange(listener),
        (listener) => rt.policy.onChange(() => listener()),
        (listener) => rt.connections.onChange(() => listener()),
        (listener) => rt.identity.onRosterChanged(() => listener()),
        (listener) => this.peers.onChange(listener)
      ]
    })
    /** Every pairing with the device `node` is one of: itself alone, without another. */
    const pairingsOf = (node: string): NodeId[] => {
      const found = services.netEngine?.devicePairings(services.netEngine.deviceKey(node as NodeId)) ?? []
      return found.length ? found.map((pairing) => pairing.node) : [node as NodeId]
    }
    const botReach: BotReachPort = {
      ...reach,
      isPhone: (node) => services.netEngine?.isPhone(node as NodeId) === true,
      enrolledPhone: (node) =>
        services.netEngine?.phoneBotsPicked(node as NodeId) === true || net.recordedNodeKind(node as NodeId) === 'phone',
      grant,
      // A bot turn held to a device (its message, a schedule or reminder it added, the work they start) acts on threads
      // no wider than the device may here now, and only reads them once the device no longer reaches the bot.
      turnLimit: botTurnLimit({
        blocked: (node) => rt.policy.isBlocked(node as NodeId),
        present: () => this.peers.accountDevices(),
        canReach: (botId, node) => reach.canReach(botId, node),
        limit: (node) => rt.policy.get(node as NodeId).maxPermissionMode
      }),
      deviceReaches: (botId, node) => pairingsOf(node).some((pairing) => reach.canReach(botId, pairing)),
      deviceBlocked: (node) => pairingsOf(node).every((pairing) => rt.policy.isBlocked(pairing)),
      botsPicked: (node) => {
        for (const pairing of pairingsOf(node)) services.netEngine?.botsPickedFor(pairing)
      },
      devices: async (prefer) => {
        const view = (await this.peers.nodes()) as {
          nodes: Array<{
            node: NodeId
            name?: string
            kind?: string
            self?: boolean
            revoked?: boolean
            connection?: string
            alternateRoute?: true
          }>
        }
        // Every device of the account, connected now or not: a paired computer that is only offline is still offered,
        // so saving Devices never drops it.
        // One entry for each device: two pairings with it share one choice.
        const devices = new Map<string, Array<(typeof view.nodes)[number]>>()
        for (const entry of view.nodes) {
          if (entry.self || entry.revoked) continue
          const key = services.netEngine?.deviceKey(entry.node) ?? entry.node
          devices.set(key, [...(devices.get(key) ?? []), entry])
        }
        return [...devices.values()]
          .map((pairings) => pairings.find((each) => each.node === prefer) ?? pairings.find((each) => !each.alternateRoute) ?? pairings[0]!)
          .map((entry): BotDeviceChoice => ({
            node: entry.node,
            name: cleanDeviceName(entry.name || 'Unnamed device'),
            kind: entry.kind === 'phone' || entry.kind === 'computer' ? entry.kind : 'unknown'
          }))
      }
    }
    services.botReach = botReach
    rt.access.compose({
      phone: (node) => services.netEngine?.isPhone(node) === true || net.recordedNodeKind(node) === 'phone',
      device: (node) => services.netEngine?.deviceKey(node) ?? node,
      gone: (node) => {
        const present = this.peers.accountDevices()
        return present !== undefined && !present.includes(node) && !DeviceRegistry.keeps(rt.db, node)
      },
      name: (node) => this.peers.name(node, 'another computer'),
      revoke: async (change) => {
        if (!this.stopped) await this.track(revokePerson({ services, closeOpen: (node) => this.closeOpen(node) }, change))
      }
    })
    // A device that leaves the account leaves every bot's list of chosen devices; read once now for any that left while
    // this computer was off. The first time the devices can be read after an update, every bot that reached every
    // device gets the devices linked then (`snapshotBotDevices`); until then such a bot reaches this computer alone.
    const dropRemoved = (): void => {
      services.snapshotBotDevices?.(() => this.peers.accountDevices())
      // A device an earlier version's switch kept from every bot: from here on the bots' own lists say so. One that
      // reached them on another pairing keeps what it used.
      if (access.settled())
        for (const node of rt.policy.botsOff())
          try {
            if (pairingsOf(node).every((pairing) => rt.policy.get(pairing).bots === 'off')) access.leaveOut(node)
            rt.policy.botsMoved(node)
          } catch (error) {
            console.warn('a device could not be taken out of the bots; it still reaches none', error instanceof Error ? error.message : String(error))
          }
      const present = this.peers.accountDevices()
      if (!present) return
      // A pairing not listed (networking off, or a pairing not serving now) is not one that was removed.
      try {
        access.dropDevices((node) => present.includes(node as NodeId) || DeviceRegistry.keeps(rt.db, node as NodeId))
      } catch {
        // The list is read again at the next change; a device that left can't call here anyway.
      }
    }
    dropRemoved()
    const offRoster = rt.identity.onRosterChanged(() => dropRemoved())
    const offPeers = this.peers.onChange(() => dropRemoved())
    // A message from a device that lost the bot, still waiting for its turn, is not delivered.
    const offWithdraw = reach.onChange(() => {
      const chat = services.personalBots?.service
      if (!chat) return
      // A device that left the account, or is blocked here, reaches no bot whatever each bot's choice says. When the
      // account's devices can't be read, only the two settings decide: a message is not dropped on a guess.
      const present = this.peers.accountDevices()?.filter((node) => !rt.policy.isBlocked(node))
      const left = (node: string): boolean => present !== undefined && !present.includes(node as NodeId)
      void this.track(chat.withdrawQueued((botId, node) => left(node) || reach.lost(botId, node))).catch(() => undefined)
    })
    this.disposers.add(() => {
      offRoster()
      offPeers()
      offWithdraw()
      reach.close()
      feedCallers.clear()
      if (services.botReach === botReach) services.botReach = undefined
    })
    this.clock = options.clock ?? systemClock
    this.remote = new RemoteApi(
      new MmsRemoteBackend(services, undefined, undefined, (node) => rt.policy.get(node).maxPermissionMode, (node) => accessPresetOf(rt.policy.get(node)) === 'full'),
      this.clock
    )
    for (const method of this.remote.methods())
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // A phone's speech follows this computer's "Run on" choice: its owner's work, which may leave. Another computer's, or
    // a device's this computer cannot place, is served here, so a request is sent on at most once.
    for (const method of phoneSpeechMethods(services.speechRelay, (node) => !this.exit.speechLeaves(node as NodeId)))
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    for (const method of voiceLearningRemoteMethods(services.voiceLearning)) rt.rpc.register(method)
    // The methods another of the user's computers calls on the threads this one runs. Registered with
    // the rest of Bridge; each call is refused unless the owner's switch is on (see `NetService`).
    const staging = new RoutedStaging({
      db: rt.db,
      blobs: rt.blobs,
      store: rt.streams,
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
    // The bots' and threads' browsers: the native browser host's tabs. A bot's are its own threads' (`owns`), a
    // thread's its own (`LegacyThreadBrowsers`).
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
      open: (threadId, url, signal) => services.browserHost.openTab(threadId, { openedBy: 'person', signal, ...(url ? { url } : {}) }),
      close: (threadId, tabId, signal) => services.browserHost.closeTab(threadId, tabId, { signal }),
      personClosed: (threadId, tabId, runId) => services.browserHost.notifyPersonClosed(threadId, tabId, runId),
      navigate: async (threadId, tabId, version, to, signal) => { await services.browserHost.navigate(threadId, tabId, version, to, { signal }) },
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
        const offWork = this.options.net.onWorkOnThreads(() => listener())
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
    // Files another device sends a bot ahead of its message: kept apart from the bot's files folder until one takes them,
    // and dropped once the device no longer reaches that bot (its level Off, left out of the bot's Devices, the bot gone,
    // the device blocked here or gone from the account), as a queued message of that device is (`offWithdraw`).
    const botStaging = new BotStaging({ folder: join(services.getProfileHomeDir(), 'bots', 'staging'), clock: this.clock })
    const stopStagingSweep = botStaging.start()
    const dropLostStaging = (): void => {
      const present = this.peers.accountDevices()
      botStaging.dropWhere(stagedFileLost({
        bots: services.personalBots?.botIds(),
        lost: (botId, node) => reach.lost(botId, node),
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
      reach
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
        devices: (prefer) => botReach.devices(prefer),
        // The account's devices whether connected now or not: a choice sent from another device may name only these.
        known: () => this.peers.accountDevices(),
        changed: (botId) => services.personalBots?.reachChanged(botId),
        // Make private from a device closes the bot to offered messages here (`offers: false`); a device never opens it.
        offers: services.botOfferAccess
      }
    }))
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // What another device follows here live. It is asked before every batch whether the device may still read it, and
    // everything open is asked again the moment an access, a bot's reach or the bots themselves change.
    const views = new LiveViews({
      source: liveSources(services, rt.policy, routes.devices),
      admit: async (subject, reader) => {
        if (subject.kind === 'terminal') await routes.admitTerminalView(reader, subject)
      },
      left: (subject, reader) => {
        if (subject.kind === 'terminal') services.ptyManager.left(subject.ptyId!, reader)
      }
    })
    this.views = views
    // A device's call may arrive after it let go of the terminal: it has the terminal only as long as it reads it.
    const terminalUsed = ({ ptyId, threadId, used, moved }: PtyUse): void => {
      const botId = terminalOwnerBot(threadId)
      if (used && moved) views.leaves({ kind: 'terminal', ...(botId === undefined ? { threadId } : { botId }), ptyId }, used as NodeId)
    }
    services.ptyManager.on('used', terminalUsed)
    this.admitLiveView = (caller, subject) => {
      if (!isBotLiveKind(subject.kind)) return routes.admitLiveView(subject)
      const { node } = caller
      if (subject.kind === 'bots') feedCallers.set(node, caller)
      const present = this.peers.accountDevices()
      if (present && !present.includes(node)) throw new NetError('forbidden')
      // A bot whose Devices leave the device out answers as one that is not there.
      if (subject.kind === 'bot' && !(services.personalBots?.botIds().includes(subject.botId!) && reach.canReach(subject.botId!, node)))
        throw new NetError('stream_unknown', 'This bot is gone.')
    }
    const recheckViews = (): void => views.recheck(false)
    services.personalBots?.events.on('changed', recheckViews)
    const offViews = [
      reach.onChange(() => {
        views.recheck(true)
        // A held reply may name a bot its device no longer reaches: it asks again, checked anew.
        routes.pages.dropAll()
      })
    ]
    this.disposers.add(() => {
      for (const off of offViews) off()
      services.personalBots?.events.off('changed', recheckViews)
      services.ptyManager.off('used', terminalUsed)
      views.close()
    })
    this.hub = new BridgeHub({
      db: rt.db,
      identity: rt.identity,
      keys: rt.keys,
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
        resolveResult: (value, client, target, rpc, method, signal) =>
          this.artifacts.resolveRouted(value, client, target, rpc, method, signal, true)
      },
      resolveResult: (...args) => this.artifacts.resolveResult(...args)
    })
    this.disposers.add(dropRetiredLater(rt.db))
    this.router = new ThreadRouter({
      services,
      net,
      peers: this.peers,
      enabled: () => this.bridgeOn(),
      hub: this.hub,
      copies: rt.remoteLists,
      signal: this.routerStop.signal,
      resolveArtifact: (node, session, value, rpc, method, signal) =>
        this.artifacts.resolveRouted(
          value,
          session,
          node,
          rpc,
          method,
          signal,
          this.peers.isEngine(node)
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
      groupsMoved: (node) => services.groupsMovedOn(node),
      waiting: (node, messages) => services.orchestrator.startedThreadMessages?.hear(node, messages),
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
      outgoing: (node) => this.router.outgoing(node),
      about: (node) => this.peers.about(node)
    })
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
    // One that is added is listed at once too.
    const offListPeers = this.peers.onChange(() => void this.lists.reconcile())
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
      sending: (...sent) => carrier.sending(...sent),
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
      openBrowserView: (node) => this.peers.openBrowserView(node, 'bot'),
      name: (node) => this.router.computer(node).name,
      self: () => rt.identity.self()?.node,
      outgoing: (node) => this.router.outgoing(node),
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
    // The clients above are held nowhere else: work reaches another computer only as its starter's.
    const exit = workExit(
      { computers: computersPort, bots: otherBots, carry: (input) => carrier.carry(input) },
      rt.access,
      (node) => this.peers.name(node, 'another computer')
    )
    this.exit = exit
    services.orchestrator.setRemoteComputers(computersPort, exit)
    const botsOf = (starter: Starter) => exit.forStarter(starter).bots
    services.otherComputersBots = botsOf
    // Replies and tags that bots of those computers keep waiting for this one, pulled here: that computer never calls
    // this one for them, so a bot's Devices list stays the only way in (`botOutbox.ts`).
    const outbox = new RemoteBotOutbox({
      registry: this.remoteBots,
      callBot: (node, method, params, options) => this.router.client.callBot(node, method, params, options),
      receive: (input) => services.personalBots?.receiveOutboxItem(input),
      carrier: {
        isRoute: (node) => carrier.isRoute(node),
        follows: (...tag) => carrier.follows(...tag),
        carry: async (input) => {
          const starter = await carrier.starterOf(input)
          return exit.refusal(starter) ? undefined : exit.forStarter(starter).carry(input)
        }
      },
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
      if (services.otherComputersBots === botsOf) services.otherComputersBots = undefined
      services.orchestrator.setRemoteComputers(undefined, undefined)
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
      offListPeers()
      if (services.threads.remoteFloor === floor) services.threads.remoteFloor = undefined
      if (services.remoteLists === this.lists) services.remoteLists = undefined
      this.lists.close()
    })
    this.artifacts = new BridgeArtifacts({
      db: rt.db,
      identity: rt.identity,
      keys: rt.keys,
      store: rt.streams,
      blobs: rt.blobs,
      rpc: rt.rpc,
      clock: this.clock,
      ownsRequest: (...args) => this.hub.ownsRequest(...args),
      canonicalRequest: (...args) => this.hub.canonicalRequest(...args),
      onPublished: (stream, record) => {
        if (net.v1On()) void this.track(net.publish(stream, record))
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
      capability: 'write',
      mutating: true,
      uploadEnabled: true,
      validate: (value) => validateHubParams('bridge.dispatch', value),
      handle: (value, context) => {
        if (!context.execution) throw new NetError('bad_request')
        return this.track(this.dispatch.run(value, context, context.execution))
      }
    })
  }

  composition(): NetDomainComposition {
    return {
      authority: this.artifacts,
      releaseHeld: (granted) => {
        // Engine pairings are never on the v1 roster: one that is serving keeps what it holds.
        const keeps = (node: NodeId): boolean => granted(node) || this.peers.serving(node)
        for (const node of new Set([...this.routes.pages.callers(), ...this.staging.callers()])) {
          if (keeps(node)) continue
          this.routes.pages.dropCaller(node)
          this.staging.dropCaller(node)
        }
        // The shells they opened here end with the permission that opened them.
        this.routes.terminals.endExcept('access_lost', keeps)
        this.views.recheck(false)
      },
      devices: () => this.peers.membership().devices,
      session: {
        capabilities: ['streams.v1', 'blobs.v1', 'rpc.v1', 'presence.v1'],
        canReceive: (descriptor, peer) => this.bridgeOn() && this.artifacts.canReceive(descriptor, peer),
        verifyRecord: (record, descriptor) => this.artifacts.verifyRecord(record, descriptor)
      },
      onActivated: () => this.activateBridge(),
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
    void this.endBlocked().catch(() => undefined)
    void this.track(this.dispatch.recover())
  }
  /** A device blocked while Bridge was off, or whose block a restart cut short, has what it left here taken away now. */
  async endBlocked(): Promise<void> {
    const { access, policy } = this.options.runtime
    for (const { node, blocked } of policy.list())
      if (blocked) await access.revokePerson({ before: access.personOf(node), after: access.personOf(node), nodes: [node] })
  }
  /** What `node` has open or held here that its access no longer covers ends. */
  private closeOpen(node: NodeId): void {
    const { access, policy } = this.options.runtime
    const { blocked, terminal } = policy.get(node)
    const off = access.personOf(node).level === 'off'
    // A shell that was already open must not outlive the permission that opened it.
    if (off || !terminal) this.routes.terminals.end(blocked ? 'blocked' : off ? 'setting_off' : 'terminal_off', node)
    // A result held for it may say what it may no longer read (a terminal's output): it asks again, checked anew.
    this.routes.pages.dropCaller(node)
    if (off) this.staging.dropCaller(node)
    this.editorAsks.accessChanged(node)
    this.views.recheck(true)
  }
  /** A computer came online or went away over the engine. */
  peersChanged(): void {
    if (!this.stopped) this.peers.changed()
  }
  /** What this computer may do on `node` changed: what it was refused there is asked for again. */
  accessThereChanged(node: NodeId): void {
    if (!this.stopped) this.router.client.statusChanged(node)
  }
  /** The method that opened `caller`'s send `stage` belongs to: a message to a bot, or a call on a thread. */
  stagedBy(stage: string, caller: RpcCaller): string {
    const method = this.staging.sendMethodOf(stage, caller.node)
    return method !== undefined && botOfSendMethod(method) !== undefined ? 'bots.send.open' : routedNetMethod('send.open')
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
    const method = this.staging.sendMethodOf(request.stage, caller.node)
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
    this.views.recheck(false)
    this.routes.pages.dropCaller(node)
    this.staging.dropCaller(node)
    this.routes.terminals.endExcept('access_lost', (other) => other !== node)
    // Its views of the bots' and threads' browsers, and the tabs it took over.
    this.botViews.releaseNode(node)
    this.threadViews.releaseNode(node)
    // Its turns are for whoever asked for the removal, who was asked about them (`removeDevice`).
    const { access } = this.options.runtime
    void access.revokePerson({ before: access.personOf(node), after: null, nodes: [node], keepTurns: true }).catch(() => undefined)
    this.peers.changed()
  }

  onClose(dispose: () => void | Promise<void>): () => void {
    if (this.stopped) throw new NetError('cancelled')
    this.disposers.add(dispose)
    return () => this.disposers.delete(dispose)
  }
  activeCount(): number {
    return this.tasks.size + this.hub.activeCount()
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
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.beginDisable()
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
    this.closing = (async () => {
      await Promise.allSettled(disposals)
      await this.hub.drain()
      while (this.tasks.size) await Promise.allSettled([...this.tasks])
      await this.dispatch.drainCleanup()
    })()
    const closing = this.closing
    void closing.catch(() => {
      if (this.closing === closing) this.closing = undefined
    })
    return this.closing
  }
}
