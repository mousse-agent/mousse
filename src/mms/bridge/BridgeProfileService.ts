import { join } from 'node:path'
import type { Starter } from '../../shared/accessByPerson'
import { revokePerson } from '../access/revokePerson'
import { workExit, type WorkExit } from '../access/workExit'
import type { MmsProfileServices } from '../MmsProfileServices'
import type { NetDomainComposition, NetRuntime, NetService } from '../net/NetService'
import type { Clock, RpcCaller, RpcContext } from '../net/contracts'
import { systemClock } from '../net/clock'
import { changesHands, isUnplaced } from '../net/store/people'
import { dropRetiredLater } from '../net/store/retired'
import {
  NetError,
  isId,
  newId,
  type NodeId
} from '../../shared/net'
import { ME } from '../../shared/accessByPerson'
import { BridgeArtifacts } from './artifacts'
import { remoteComputersPort } from './routed/remoteComputers'
import { BridgeHub } from './hub'
import { validateHubParams } from './hub/validation'
import { MmsRemoteBackend, RemoteApi } from './remote'
import { accountDevices, createBotReach } from './remote/botReach'
import { otherComputersBots } from './routed/otherComputersBots'
import { RemoteBotOutbox } from './routed/RemoteBotOutbox'
import { BotCarrier } from './routed/BotCarrier'
import { qualifyId } from '../../shared/threadRef'
import { LegacyBotBrowsers, LegacyThreadBrowsers, type LegacyBotBrowserSource } from './remote/legacyBotBrowser'
import type { BotReachPort } from '../protocol/botReachPort'
import { botOfSendMethod, openRemoteBotFile, remoteBotMethods } from './remote/RemoteBots'
import { BotStaging, stagedFileLost } from './remote/botStaging'
import { voiceLearningRemoteMethods } from '../voiceLearning/methods'
import { phoneSpeechMethods } from './remote/speech'
import { DispatchService, mmsDispatchRuntime, type DispatchRuntime } from './dispatch'
import { ProviderEventRelay } from './routed/providerEvents'
import { OwnerRoutes } from './routed/OwnerRoutes'
import { PeerDirectory } from './peers'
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
import { DeviceRegistry } from '../netEngine/store'
import { LiveViews } from './live/LiveViews'
import { terminalOwnerBot } from '../../shared/bots/personal/terminal'
import type { PtyUse } from '../terminals/PtyManager'
import { liveSources } from './live/sources'
import { readerSources } from './live/reader'
import { personSees } from '../data/localOnlyThreads'
import type { BotFileRead, HeldReplyRead, StagedWrite } from '../netEngine/session/host'
import { busyError } from '../../shared/net/busy'
import { deviceNameOf } from './routed/deviceName'
import { clearDeviceRules, deviceActivityOf, validateActivityParams } from './deviceActivity'
import type { BridgeActivityMethod, BridgeActivityParams } from '../../shared/bridge/deviceActivity'
import { BOT_FILE_BLOB_READS_PER_CALLER, BOT_FILE_PICTURES_VERSION } from '../../shared/bots/personal/remoteFiles'

/** When the end of a handover that failed is tried again; the last one again and again. */
export const HANDOVER_RETRIES_MS = [60_000, 5 * 60_000, 30 * 60_000]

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
  /** Drops the files `node` sent ahead of a message to a bot. */
  private readonly dropBotFiles: (node: NodeId) => void
  /** This computer's threads' browsers as the user's other computers and phones watch and use them (`browser.view.*`). */
  readonly threadViews: LegacyThreadBrowsers
  private readonly routerStop = new AbortController()
  readonly dispatch: DispatchService
  private readonly remote: RemoteApi
  private readonly routes: OwnerRoutes
  /** What the user's other devices follow here live. */
  private readonly views: LiveViews
  private readonly admitLiveView: (caller: RpcCaller, subject: LiveSubject) => void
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
    const { sees } = personSees(services.threads)
    rt.access.sees = sees
    this.peers = options.peers ?? new PeerDirectory({ net, engine: () => undefined })
    const reach = createBotReach({
      privacy: services.botPrivacy,
      full: (node) => rt.people.personOf(node as NodeId).level === 'full',
      devices: () => this.peers.accountDevices(),
      changes: [
        (listener) => services.botPrivacy.onChange(listener),
        (listener) => rt.people.onChange(() => listener()),
        (listener) => rt.identity.onRosterChanged(() => listener()),
        (listener) => this.peers.onChange(listener)
      ]
    })
    const botReach: BotReachPort = {
      ...reach,
      isPhone: (node) => services.netEngine?.isPhone(node as NodeId) === true,
      enrolledPhone: (node) =>
        (services.netEngine?.isPhone(node as NodeId) === true && rt.people.personOf(node as NodeId).id === ME) || net.recordedNodeKind(node as NodeId) === 'phone',
    }
    services.botReach = botReach
    // Bridge may be off by now: what a person has going is this computer's own, so it ends as long as this storage is open.
    const over = (): boolean => net.openedRuntime() !== rt
    rt.people.endsWork = true
    rt.access.revokePerson = async (change) => {
      if (over()) return
      // Only a handover ends all of it: a new name or level meanwhile leaves the mark.
      const given = change.nodes.filter((node) => changesHands(change.before, node, change.after?.id))
      // The wait is over: views refused meanwhile are asked for again, and nothing ends.
      if (change.again && !given.length) return this.stopped ? undefined : this.views.recheck(true)
      try {
        // What can end now does, also when the mark can't be read: only its end waits for that.
        let ending: string[] | undefined
        try {
          ending = rt.people.unfinished(given, change.editors)
        } catch (error) {
          console.warn('the mark of a handover could not be read', { nodes: given, error: error instanceof Error ? error.message : String(error) })
        }
        const ended = change.editors || await this.track(revokePerson({ services, closeOpen: (node, handedOver) => this.closeOpen(node, handedOver), handOver: (node) => rt.rpc.handOver(node) }, change))
        if (!given.length) return
        // Cut short by a stop, it stays marked, and the next start ends it.
        if (over()) return
        if (ended && ending) {
          // Only a new editor connection waits for the rest (`EditorTunnels`).
          rt.people.workEnded(ending)
          peopleChanged()
          const editors = await this.track(Promise.all([net.editorsHandedOver(given), services.netEngine?.editorsHandedOver(given) ?? true]))
          if (over()) return
          if (!editors.includes(false)) return allEnded(given, ending)
        }
      } catch (error) {
        if (!given.length) throw error
        console.warn('a handover could not be finished', { nodes: given, error: error instanceof Error ? error.message : String(error) })
      }
      // Something failed: the device's work waits, everybody else's goes on, and it is tried again.
      if (over()) return
      rt.people.hold(given)
      const left = rt.people.handingOver()
      for (const node of given) if (left.includes(node)) retryLater(node)
      peopleChanged()
    }
    // Everything has ended. Only noting that is tried again: the next person may have an editor here by then.
    const allEnded = (given: readonly NodeId[], ending: readonly string[], tries = 0): void => {
      if (over()) return
      try {
        rt.people.finished(ending)
        const left = rt.people.handingOver()
        for (const node of given) if (!left.includes(node)) retries.delete(node)
      } catch (error) {
        console.warn('a finished handover could not be noted', { nodes: given, error: error instanceof Error ? error.message : String(error) })
        setTimeout(() => allEnded(given, ending, tries + 1), HANDOVER_RETRIES_MS[Math.min(tries, HANDOVER_RETRIES_MS.length - 1)]).unref?.()
      }
    }
    const retries = new Map<NodeId, { tries: number; waiting: boolean }>()
    const retryLater = (node: NodeId): void => {
      const retry = retries.get(node) ?? { tries: 0, waiting: false }
      retries.set(node, retry)
      if (retry.waiting) return
      retry.waiting = true
      setTimeout(() => {
        retry.waiting = false
        if (!over()) rt.people.resumeHandovers(node)
      }, HANDOVER_RETRIES_MS[Math.min(retry.tries++, HANDOVER_RETRIES_MS.length - 1)]).unref?.()
    }
    // Every window of this computer reads its people again, whoever changed them.
    const peopleChanged = (): void => services.events.emit({
      channel: 'protocol:event',
      data: { type: 'ui.notify', data: { kind: 'net-engine', profileId: services.profileId } }
    })
    // A device removed from the account on another computer is nobody's here from then on, so what it has going ends
    // (`revokePerson`). A list that can't be read removes nobody. Back on the account, it is asked again whose it is.
    const forgetRemoved = (): void => {
      const listed = accountDevices(rt.identity)
      const gone = listed && rt.people.nodes().filter((node) => !listed.includes(node) && !DeviceRegistry.keeps(rt.db, node))
      if (gone?.length) rt.people.forget(gone)
    }
    this.disposers.add(rt.identity.onRosterChanged(forgetRemoved))
    // One this computer heard of while no daemon ran; once the rest of the bridge is there to end what it left.
    setImmediate(() => { if (!this.stopped) forgetRemoved() })
    // A message from a device that lost the bot, still waiting for its turn, is not delivered.
    const offWithdraw = reach.onChange(() => {
      const chat = services.personalBots?.service
      if (!chat) return
      void this.track(chat.withdrawQueued((botId, node) => !reach.stillReaches(botId, node))).catch(() => undefined)
    })
    this.disposers.add(() => {
      offWithdraw()
      reach.close()
      if (services.botReach === botReach) services.botReach = undefined
    })
    this.clock = options.clock ?? systemClock
    this.remote = new RemoteApi(
      new MmsRemoteBackend(services, undefined, undefined, (node) => rt.people.personOf(node).level === 'full'),
      this.clock,
      { services, people: rt.people }
    )
    for (const method of this.remote.methods())
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // The speech of a phone of mine follows this computer's "Run on" choice: its owner's work, which may leave. Another
    // computer's, my own too, or a device's this computer cannot place, is served here, so a request is sent on at most once.
    for (const method of phoneSpeechMethods(services.speechRelay, (node) => !(botReach.enrolledPhone?.(node) && this.exit.speechLeaves(node as NodeId)), (node) => rt.people.personOf(node as NodeId).id === ME, () => services.voiceLearning.activeTerms(), (node) => rt.people.personOf(node as NodeId).id))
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
      shared: (threadId) => routes.sharesThread(threadId),
      // A person's access changing ends at once what their devices may no longer have.
      onChange: (listener) => rt.people.onChange(() => listener())
    })
    const threadViews = this.threadViews
    this.disposers.add(() => threadViews.close())
    const routes = new OwnerRoutes({
      services,
      providerEvents,
      threadBrowsers: threadViews,
      rpc: rt.rpc,
      people: rt.people,
      host: services.people,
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
    // and dropped once the device no longer reaches that bot (its person without Full, the bot private or gone,
    // the device gone from the account), as a queued message of that device is (`offWithdraw`).
    const botStaging = new BotStaging({ folder: join(services.getProfileHomeDir(), 'bots', 'staging'), clock: this.clock })
    const stopStagingSweep = botStaging.start()
    this.dropBotFiles = (node) => void botStaging.dropWhere((_botId, caller) => caller === node)
    const dropLostStaging = (): void => {
      botStaging.dropWhere(stagedFileLost({
        bots: services.personalBots?.botIds(),
        lost: (botId, node) => !reach.stillReaches(botId, node)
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
    // Watched on a stream of each view's own; a device that loses the bot loses its view and its hold at once, as does every device of a bot that is gone.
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
      // Which bots the calling device sees.
      reach: botReach,
      handovers: (node) => rt.people.handovers(node),
    }))
      rt.rpc.register({
        ...method,
        handle: (params, context) => this.track(method.handle(params, context))
      })
    // What another device follows here live. It is asked before every batch whether the device may still read it, and
    // everything open is asked again the moment an access, a bot's reach or the bots themselves change.
    const views = new LiveViews({
      source: liveSources(services, rt.people),
      readers: readerSources(services, (node) => rt.people.personOf(node)),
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
      if (!isBotLiveKind(subject.kind)) return routes.admitLiveView(subject, caller.node)
      const { node } = caller
      const present = this.peers.accountDevices()
      if (present && !present.includes(node)) throw new NetError('forbidden')
      // A private bot answers as one that is not there.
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
      }),
      rt.people.onChange(({ before, after, nodes, editors }) => {
        if (!editors && before.id !== after?.id) for (const node of nodes) services.speechRelay.handedOver(node)
      }),
      rt.people.onChange(peopleChanged)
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
    // A device whose person may do more or less here, or that connects or disconnects, is dropped from (or read into) the lists at
    // once, cached rows and all.
    const offPeople = rt.people.onChange(() => void this.lists.reconcile())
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
    const offBotPeople = rt.people.onChange(() => void this.remoteBots.reconcile())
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
      // Turned Off here. One nobody was asked about yet, as a computer that is only used from here, is not refused.
      blocked: (node) => {
        const person = rt.people.personOf(node)
        return person.level === 'off' && !isUnplaced(person, node)
      },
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
    // this one for them, so whether a bot is private is asked on its own computer alone (`botOutbox.ts`).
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
      offBotPeople()
      offBotConnections()
      offBotPeers()
      this.botRouter.close()
      this.remoteBots.close()
      this.remoteTellings.close()
    })
    this.disposers.add(() => {
      offPeople()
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
    void this.endBelowFull().catch(() => undefined)
    void this.track(this.dispatch.recover())
  }
  /** What a person lost while Bridge was off, or a restart cut short, is taken away now. Doing it twice does no harm. */
  async endBelowFull(): Promise<void> {
    const { access, people } = this.options.runtime
    for (const node of people.belowFull()) await access.revokePerson({ before: access.personOf(node), after: access.personOf(node), nodes: [node] })
  }
  /** What `node` has open or held here that its access no longer covers ends; all of it once the device is `handedOver`. */
  private closeOpen(node: NodeId, handedOver: boolean): void {
    // Its calls under way: a Git fetch, a save, a read that needs Full. What it may still ask for goes on.
    this.options.runtime.rpc.abortRefused(node)
    if (handedOver || this.options.runtime.people.personOf(node).level !== 'full') {
      // A shell that was already open must not outlive the Full that opened it.
      this.routes.terminals.end('blocked', node)
      this.staging.dropCaller(node)
    }
    if (handedOver) {
      this.dropBotFiles(node)
      this.botViews.releaseNode(node)
      this.threadViews.releaseNode(node)
    }
    // A result held for it may say what it may no longer read (a terminal's output): it asks again, checked anew.
    this.routes.pages.dropCaller(node)
    this.remote.dropPages(node)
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
   * (that the device sees that bot), so a device that lost the bot writes nothing more.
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
    const { access } = this.options.runtime
    void access.revokePerson({ before: access.personOf(node), after: null, nodes: [node] }).catch(() => undefined)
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
  /** Answers the Devices screen of this computer's windows (`bridge.activity`, `bridge.clearDeviceRules`). */
  activityAbout<M extends BridgeActivityMethod>(method: M, value: unknown): unknown {
    if (this.stopped) throw new NetError('cancelled')
    const params = validateActivityParams(method, value)
    const sources = {
      services: this.options.services,
      runtime: this.options.runtime,
      now: this.clock.now(),
      name: (node: NodeId) => this.peers.name(node, 'another computer')
    }
    if (method === 'bridge.activity') return deviceActivityOf(sources, params as BridgeActivityParams['bridge.activity'])
    return clearDeviceRules(sources, params as BridgeActivityParams['bridge.clearDeviceRules'])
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
