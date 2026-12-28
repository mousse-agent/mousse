import { Suspense, lazy, useEffect, useRef, useCallback, useState, startTransition, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'

import { useChatsStore } from './stores/chatsStore'
import { useProfileGroups, useViewedGroup } from './stores/profileGroups'
import { useGroupsStore } from './stores/groupsStore'
import { followPushedList } from './lib/followPushedList'
import { OrchestratorChat } from './components/OrchestratorChat'

import { MainViewTabs } from './components/MainViewTabs'

import { MainViewPanel } from './components/MainViewPanel'
import { NativeBrowserPip } from './components/NativeBrowserPip'
import { KeepMounted } from './components/KeepMounted'

import { ThreadsSidebar } from './components/ThreadsSidebar'
import { SlidingThreadsPane } from './components/SlidingThreadsPane'
import { RunStrip } from './components/automations/inbox/RunStrip'
import { useInboxShowsThread } from './components/automations/inbox/inboxStore'
import { NavigationRail } from './components/NavigationRail'
import { connectExtensionsStore } from './stores/extensionsStore'
import { useThreadsPeek } from './hooks/useThreadsPeek'
import { ThreadSideCard } from './components/sideCard/ThreadSideCard'
import { QuickActionEditorHost } from './components/QuickActionEditor'
import { WorkspaceLoading } from './components/WorkspaceLoading'
import type { GitSetup } from '../shared/gitSetup'
import { WarmChat } from './components/WarmChat'
import { CONNECTING_TEXT } from './lib/serviceConnection'
import { useOnboarding } from './components/onboarding/Onboarding'
import { ChatWallpaper } from './components/ChatWallpaper'
import { showSavedView } from './lib/warmHandover'

import { LinuxWindowResizeHandles } from './components/LinuxWindowResizeHandles'
import { TitleBar } from './components/TitleBar'
import { CommandPalette } from './components/CommandPalette'
import { NewProjectDialog } from './components/NewProjectDialog'
import { SelectionReplyButton } from './components/SelectionReplyButton'
import { ToastHost } from './components/ui/Toast'
import { RemoteUpdateToast } from './components/updates/RemoteUpdateToast'
import { WhatsNewModal } from './components/changelog/WhatsNewModal'
import { PairLinkHost } from './components/netEngine/PairLinkHost'
import { BugReportDialogHost } from './components/bugReports/BugReportDialog'
import { useBugReportStore } from './stores/bugReportStore'
import { ThreadRenameDialog } from './components/ThreadRenameDialog'
import { showThreadToast, watchOpenedThreadToasts } from './lib/threadToasts'
import { showLocalOnlyRefusal } from './lib/actionToast'
import { watchDeletedShownThread } from './lib/leaveDeletedThread'

import { openSurface } from './lib/surfaces'
import { DEFAULT_THREADS_SIDEBAR_WIDTH, resizerKeyTarget } from './lib/resizerKeys'
import { skipTurnsOutOfSight } from './lib/resizeDrag'
import { mainAreaStyle, mainAreaWidthAtPointer, mainAreaWidthBounds } from './lib/panelSplit'
import { selectThread } from './lib/threadActions'
import { useShownBotThread } from './lib/botThread'
import { useBotPanelTarget, useBotPanelWidth } from './stores/panelTargetStore'
import { isSessionClosing } from './lib/errorText'
import { samePlainData, useAppStore, withNewerTimes, type ThreadViewSnapshot } from './stores/appStore'
import { watchThreadTranscripts } from './stores/threadTranscriptEvents'
import { createMessageUpdateBatcher } from './stores/messageUpdateBatcher'
import { applyStreamedUpdates, landMessage } from './stores/liveTextStore'
import { useViewSwap } from './lib/motion'
import { usePanelClosing } from './lib/panelPresence'
import { useMemoryNotices } from './hooks/useMemoryNotices'
import { useAccountPhoneNotices } from './lib/accountPhoneNotices'
import { useWindowCounters } from './lib/windowCounters'
import { lastUsedChatModel, normalizeRunSettings } from '../shared/settings'
import { isOlderThreadList, threadRowAction, withThreadRow, type ThreadListVersion, type ThreadRowPayload } from '../shared/types'
import { useAppCommands } from './commands/useAppCommands'
import { useBotsStore } from './stores/botsStore'
// Rail pages, Chats and New bot load as their own chunks; see lib/lazySurfaces.
import { AutomationsPage, BotThreadHeader, ChatDialogsHost, ChatWorkspace, NewBotDialogHost, SubscriptionUsagePage } from './lib/lazySurfaces'
import { useCommandShortcuts } from './commands/useCommandShortcuts'

import './styles/app.css'
import { errorText } from './lib/errorText'



const MIN_THREADS_SIDEBAR_WIDTH = 180

const MAX_THREADS_SIDEBAR_WIDTH = 480

const threadsSidebarMaxWidth = (): number =>
  Math.max(MIN_THREADS_SIDEBAR_WIDTH, Math.min(MAX_THREADS_SIDEBAR_WIDTH, window.innerWidth * 0.4))

/**
 * The row the conversation shares with the panel area: their two widths, without the divider between
 * them, and the panel area's right edge. The panel area keeps a width in pixels within this row's
 * bounds (lib/panelSplit).
 */
export function conversationRow(sidebar: HTMLElement | null) {
  const main = sidebar?.parentElement?.querySelector<HTMLElement>(':scope > .main-area')
  if (!sidebar || !main) return null
  const { right, width: mainWidth } = main.getBoundingClientRect()
  // In Chats, a bot's panel sits beside the chats pane while this aside is hidden: measure the pane on screen.
  const asideWidth = sidebar.getBoundingClientRect().width
  const chats = asideWidth > 0 ? null : sidebar.parentElement?.querySelector<HTMLElement>(':scope > .keep-mounted-pane:not([hidden])')
  const width = (chats ? chats.getBoundingClientRect().width : asideWidth) + mainWidth
  return width > 0 ? { right, width, mainWidth } : null
}

// The thread list arrives as `threads.updated` pushes (and again after a reconnect or an event gap). It is read
// again when the window comes back and, for a push lost anyway, once a minute while the window shows.
const THREAD_LIST_FALLBACK_MS = 60_000

/** How long the window says only Connecting… while it opens: after that it says it could not connect, with Retry. */
const OPENING_LIMIT_MS = 30_000



// What this window's profile showed last time is in the store before App first renders, so the window's first frame
// shows it. It is read once, from this computer only; the service is not asked and nothing in it is sent there.
showSavedView()

const ExtensionsPage = lazy(() => import('./components/extensions/ExtensionsPage').then((module) => ({ default: module.ExtensionsPage })))

export default function App() {

  useCommandShortcuts()
  useAppCommands()
  useMemoryNotices()
  useAccountPhoneNotices()
  useWindowCounters()
  const setShortcuts = useAppStore((s) => s.setShortcuts)
  const usageOpen = useAppStore((s) => s.usageOpen)
  const setUsageOpen = useAppStore((s) => s.setUsageOpen)
  useEffect(() => {
    const openUsage = () => setUsageOpen(true)
    window.addEventListener('mousse:open-usage', openUsage)
    return () => window.removeEventListener('mousse:open-usage', openUsage)
  }, [setUsageOpen])
  const profileId = useAppStore((s) => s.profileId)
  const profileReady = useAppStore((s) => s.profileReady)
  // First-run setup covers the app as Settings does: what is typed there never reaches the message box behind it.
  const settingUp = useOnboarding((s) => s.open)
  const overlayOpen = useAppStore((s) => s.settingsOpen) || settingUp
  const extensionsOpen = useAppStore((s) => s.extensionsOpen)
  const railPageOpen = useAppStore((s) => s.scheduledOpen || s.usageOpen || s.extensionsOpen)
  // Installed extensions and open panels follow MMS for the bound profile (the rail's update dot reads them too).
  useEffect(() => profileReady ? connectExtensionsStore() : undefined, [profileReady, profileId])
  const automationsOpen = useAppStore((s) => s.scheduledOpen)
  // The Automations page shows a run's thread: the workspace's conversation (and its panel) beside the Runs list,
  // which takes the threads sidebar's place.
  const inboxThread = useInboxShowsThread() && automationsOpen
  const workspaceReady = useAppStore((s) => s.workspaceReady)
  // What this window's profile showed last time, on screen until the workspace is ready (showWarmView).
  const warmShown = useAppStore((s) => s.warmView !== null)
  // The sidebar and conversation are laid out: from the trusted binding, or earlier from the warm start.
  const workspaceShown = profileReady || warmShown
  const newBotOpen = useBotsStore((s) => s.newBotOpen)
  const newChatOpen = useChatsStore((s) => s.newChatOpen)
  const botDialogOpen = useBotsStore((s) => s.dialog !== null)
  // The Automations page's (hidden) shell is there from the profile binding; the page itself mounts when
  // opened (including before the workspace is ready) and then stays mounted so its state survives.
  const [automationsMounted, setAutomationsMounted] = useState(false)
  if (!automationsMounted && profileReady && automationsOpen) setAutomationsMounted(true)
  const sidebarMode = useAppStore((s) => s.sidebarMode)
  // Only whether the sidebar shows Chats: switching it between Projects and Threads redraws the sidebar, not the app.
  const chatsListShown = useAppStore((s) => s.threadsSidebarView === 'chats')
  // The workspace beside the sidebar swaps when a thread or a bot is opened from the other side (the sidebar's tabs
  // alone never swap it): the new one shows at once and settles in (sidebar-view-motion.css).
  const sidebarAnimations = useAppStore((s) => s.sidebarAnimations)
  const shimmerAnimations = useAppStore((s) => s.shimmerAnimations)
  const { shown: workspaceMode, phase: workspaceSwap } = useViewSwap(sidebarMode, sidebarAnimations)
  // A run's thread from the Automations page always shows as a conversation, whatever Chats was showing.
  const layoutMode = inboxThread ? 'projects' : workspaceMode
  // A bot's thread opened in its chat pane: Chats stays on screen, and the conversation pane shows the thread there,
  // under the bot's header, in the chat pane's place.
  const shownBotThread = useShownBotThread()
  const botThread = layoutMode === 'chats' ? shownBotThread : null
  useEffect(() => {
    if (!profileReady) return
    useChatsStore.getState().activate(profileId)
  }, [profileId, profileReady])
  useProfileGroups(profileReady ? profileId : null, sidebarMode === 'chats' || chatsListShown)

  const setThreadPanelWidth = useAppStore((s) => s.setMainAreaWidth)

  const applyThreadMessages = useAppStore((s) => s.applyThreadMessages)

  const setAgents = useAppStore((s) => s.setAgents)

  const setTasks = useAppStore((s) => s.setTasks)

  const applyThreadView = useAppStore((s) => s.applyThreadView)

  const setAppInfo = useAppStore((s) => s.setAppInfo)

  const setMainView = useAppStore((s) => s.setMainView)

  const mainView = useAppStore((s) => s.mainView)

  const mainAreaOpen = useAppStore((s) => s.mainAreaOpen)
  const threadPanelWidth = useAppStore((s) => s.mainAreaWidth)
  // The app panel stays laid out while it slides out (app.css: .main-area.is-closing).
  // A bot's chat on screen in Chats makes the bot the panel's target: the panel opens and closes with the bot's own
  // tabs, keeps the bot's width, and the thread's panel state stays as it was.
  const botTarget = useBotPanelTarget()
  const [botPanelWidth, setBotPanelWidth] = useBotPanelWidth(botTarget?.botId ?? null)
  const botFullScreen = Boolean(botTarget?.open && botTarget.fullScreen)
  // Group settings covers the messages, so a new one is still told.
  const groupSettings = useGroupsStore((s) => s.panel === 'group')
  useViewedGroup(layoutMode === 'chats' && !groupSettings && !botThread && !botFullScreen && !railPageOpen && !overlayOpen)
  const panelAvailable = layoutMode === 'projects' || (botThread !== null && mainView === 'subagent') || botTarget !== null
  const panelOpen = botTarget ? botTarget.open : mainAreaOpen && panelAvailable
  const panelClosing = usePanelClosing(panelOpen) && panelAvailable
  const panelShown = panelOpen || panelClosing
  // Each target keeps its own width: the divider and its keys move the one on screen.
  const mainAreaWidth = botTarget ? botPanelWidth : threadPanelWidth
  const setMainAreaWidth = botTarget ? setBotPanelWidth : setThreadPanelWidth
  const setMainAreaWidthRef = useRef(setMainAreaWidth)
  setMainAreaWidthRef.current = setMainAreaWidth

  const setMainAreaOpen = useAppStore((s) => s.setMainAreaOpen)

  const threadsSidebarOpen = useAppStore((s) => s.threadsSidebarOpen)

  const threadsSidebarWidth = useAppStore((s) => s.threadsSidebarWidth)

  const setThreadsSidebarWidth = useAppStore((s) => s.setThreadsSidebarWidth)

  const setThreadsSidebarOpen = useAppStore((s) => s.setThreadsSidebarOpen)

  const setProjects = useAppStore((s) => s.setProjects)

  const setThreads = useAppStore((s) => s.setThreads)
  const switchToThread = useAppStore((s) => s.switchToThread)
  const setThreadActivity = useAppStore((s) => s.setThreadActivity)
  const setTurnState = useAppStore((s) => s.setTurnState)
  const setTurnSnapshot = useAppStore((s) => s.setTurnSnapshot)

  const [resizing, setResizing] = useState<'main' | 'threads' | null>(null)
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0)
  const [gitSetup, setGitSetup] = useState<GitSetup>(null)
  const retryBootstrap = useCallback(() => setBootstrapAttempt((attempt) => attempt + 1), [])
  // The window is taking longer than `OPENING_LIMIT_MS` to open. What it asked main is still under way: the answer, when
  // it comes, opens it.
  const [overdue, setOverdue] = useState(false)
  const openingError = bootstrapError ?? (overdue && !workspaceReady ? CONNECTING_TEXT : null)
  useEffect(() => {
    if (workspaceReady) return
    const timer = setTimeout(() => setOverdue(true), OPENING_LIMIT_MS)
    return () => { clearTimeout(timer); setOverdue(false) }
  }, [workspaceReady, bootstrapAttempt])
  // Main gave up and connected after all (another window asked, the service was restarted): this window asks again.
  useEffect(() => {
    if (!bootstrapError) return
    return window.mousse.app.onServiceConnectionChanged((state) => { if (state === 'ready') retryBootstrap() })
  }, [bootstrapError, retryBootstrap])
  const installGit = useCallback(() => {
    void window.mousse.app.installGit().then((finished) => {
      if (finished) retryBootstrap()
    }).catch(() => retryBootstrap())
  }, [retryBootstrap])
  // A rail page that replaces the workspace hides the sidebar, so the peek stands down for it.
  const threadsPeek = useThreadsPeek(!threadsSidebarOpen && !railPageOpen)
  const resizeRef = useRef<{
    kind: 'main' | 'threads' | null
    pointerId: number | null
    clientX: number | null
    frame: number | null
    /** Lays out the turns skipped during the drag. */
    showTurns: (() => void) | null
  }>({ kind: null, pointerId: null, clientX: null, frame: null, showTurns: null })
  const sidebarRef = useRef<HTMLElement>(null)
  const threadsPaneRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (profileReady) return
    let live = true
    let receivedUpdate = false
    const unsubscribe = window.mousse.app.onGitSetupChanged((setup) => {
      receivedUpdate = true
      setGitSetup(setup)
    })
    void window.mousse.app.gitSetup().then((setup) => {
      if (live && !receivedUpdate) setGitSetup(setup)
    }).catch(() => {})
    return () => {
      live = false
      unsubscribe()
    }
  }, [profileReady])
  useEffect(() => {
    if (profileReady) return
    let disposed = false
    setBootstrapError(null)
    // These bootstrap methods establish the exact window's trusted binding.
    // No profile-scoped content request may use the initial placeholder ID.
    void Promise.all([window.mousse.profiles.list(), window.mousse.profiles.status()])
      .then(([listed, status]) => {
        if (disposed) return
        const bound = status.binding?.profileId
        if (!bound || !listed.profiles.some((profile) => profile.id === bound)) {
          throw new Error('Workspace profile binding is unavailable')
        }
        useAppStore.getState().activateProfile(bound)
      }).catch((error: unknown) => {
        if (!disposed && !isSessionClosing(error)) setBootstrapError(errorText(error))
      })
    return () => { disposed = true }
  }, [profileReady, bootstrapAttempt])

  useEffect(() => {
    const platform = window.mousse.platform
    const root = document.documentElement
    root.classList.toggle('platform-darwin', platform === 'darwin')
    root.classList.toggle('platform-win32', platform === 'win32')
    if (!profileReady) return
    setBootstrapError(null)
    useAppStore.setState({ workspaceReady: false })

    // Do not let list reconciliation overwrite newer events that arrive while
    // the IPC request is in flight.
    let threadListRevision = 0
    // The newest list snapshot this window holds (`ThreadListVersion`). A list older than it, such as the startup
    // list arriving after a push made while the projects were still loading, is dropped.
    let heldThreadList: ThreadListVersion | undefined
    let threadRefreshInFlight = false
    let threadRefreshQueued = false
    let disposed = false
    let hydrationFinished = false
    let hydrationReceived = false
    const isCurrentProfile = (): boolean =>
      !disposed && useAppStore.getState().profileId === profileId
    const applyIfCurrent = <T,>(apply: (value: T) => void) => (value: T): void => {
      if (isCurrentProfile()) apply(value)
    }
    let liveSettingsReceived = false
    const applyExperimentalSettings = (settings: Awaited<ReturnType<typeof window.mousse.settings.get>>) => {
      useAppStore.setState({
        sidebarAnimations: settings?.experimental?.sidebarAnimations !== false,
        newChatAnimations: settings?.experimental?.newChatAnimations !== false,
        shimmerAnimations: settings?.experimental?.shimmerAnimations !== false
      })
    }
    const finishHydration = (): void => {
      if (isCurrentProfile() && hydrationFinished && hydrationReceived) {
        // The real chat takes the warm start's place in this update.
        useAppStore.setState({ workspaceReady: true, warmView: null })
      }
    }

    const applyThreadList = (threads: Awaited<ReturnType<typeof window.mousse.threads.listAll>>, version?: ThreadListVersion) => {
      if (!isCurrentProfile()) return
      if (isOlderThreadList(version, heldThreadList)) return
      if (version) heldThreadList = version
      threadListRevision += 1
      setThreads(withNewerTimes(threads, useAppStore.getState().threads))
    }

    // One thread's change: put in the list held when it is newer than that list; read the whole list again when there
    // is no versioned list to put it in, or it comes from a restarted service.
    const applyThreadRow = (row: ThreadRowPayload) => {
      if (!isCurrentProfile()) return
      const action = threadRowAction(row.version, heldThreadList)
      if (action === 'drop') return
      if (action === 'refresh') {
        void refreshThreads()
        return
      }
      heldThreadList = row.version
      threadListRevision += 1
      const held = useAppStore.getState().threads
      setThreads(withNewerTimes(withThreadRow(held, row), held))
    }

    const refreshThreads = async (): Promise<void> => {
      if (disposed) return
      if (threadRefreshInFlight) {
        threadRefreshQueued = true
        return
      }
      threadRefreshInFlight = true
      const requestedAtRevision = threadListRevision
      try {
        const { threads, version } = window.mousse.threads.listAllVersioned
          ? await window.mousse.threads.listAllVersioned()
          : { threads: await window.mousse.threads.listAll(), version: undefined }
        // Never let an older list request overwrite a newer live event, nor a list older than the one held.
        if (isCurrentProfile() && requestedAtRevision === threadListRevision && !isOlderThreadList(version, heldThreadList)) {
          if (version) heldThreadList = version
          setThreads(withNewerTimes(threads, useAppStore.getState().threads))
        }
      } catch {
        // Reconnect handling will retry; keep the last good sidebar snapshot.
      } finally {
        threadRefreshInFlight = false
        if (threadRefreshQueued && !disposed) {
          threadRefreshQueued = false
          void refreshThreads()
        }
      }
    }
    void window.mousse.app.getInfo().then((info) => {
      if (!isCurrentProfile()) return
      setAppInfo(info)
      const root = document.documentElement
      root.classList.toggle('platform-darwin', info.platform === 'darwin')
      root.classList.toggle('platform-win32', info.platform === 'win32')
    })



    // The bound profile's shortcut overrides, bot-thread notifications and new-chat worktree default; later changes arrive through settings.onChanged below.
    window.mousse.settings.get().then(applyIfCurrent((settings) => {
      if (!liveSettingsReceived) applyExperimentalSettings(settings)
      setShortcuts(settings.shortcuts ?? {})
      useAppStore.getState().setNotifyBotThreads(settings.notifications?.botThreads === true)
      useAppStore.getState().setRunDefaults(normalizeRunSettings(settings.runs))
      useAppStore.setState({ lastUsedModel: (settings?.provider && lastUsedChatModel(settings)) ?? null })
      useBugReportStore.getState().setSettings(settings.errorReports)
    })).catch(() => {})
    void window.mousse.threads.getActivity().then(applyIfCurrent(setThreadActivity))
    window.mousse.turn.getSnapshot().then(applyIfCurrent(setTurnSnapshot)).catch(() => {})

    const isSelectedThread = (threadId: string): boolean => {
      if (!isCurrentProfile()) return false
      const active = useAppStore.getState().activeThreadId
      // Unbound / early-boot messages use a sentinel; accept only when no thread is selected.
      if (threadId === '__unbound__') return active == null
      return active === threadId
    }

    // Streamed updates of the selected thread reach the store once per frame (see messageUpdateBatcher).
    // Anything else that changes the transcript applies the held updates first, so order is kept.
    // The Usage page covers the workspace: the transcript catches up in one write when it closes.
    const messageUpdates = createMessageUpdateBatcher({
      // Text added to a reply on screen, or to the thought being written, goes to its live text (see liveTextStore); the rest to the store.
      apply: (_threadId, messages) => {
        const state = useAppStore.getState()
        applyStreamedUpdates(messages, state.messages, state.updateMessages)
      },
      isCurrent: isSelectedThread,
      held: () => useAppStore.getState().usageOpen
    })
    const stopHoldingUpdates = useAppStore.subscribe((state, previous) => {
      if (previous.usageOpen && !state.usageOpen) messageUpdates.flush()
    })

    // A thread's view: from the select and catch-ups (`thread:view`), or the whole transcript of the thread being opened.
    const showView = (view: ThreadViewSnapshot): void => {
      const state = useAppStore.getState()
      const opening = isCurrentProfile() && state.openingThreadId === view.threadId
      if (!opening && !isSelectedThread(view.threadId)) return
      messageUpdates.flush()
      // The first transcript a thread shows paints in the next frame; later views (a catch-up, a reconnect) can wait
      // behind input.
      if (opening || state.transcriptPending) applyThreadView(view)
      else startTransition(() => applyThreadView(view))
      hydrationReceived = true
      finishHydration()
    }

    const unsubs = [
      watchThreadTranscripts({
        message: ({ threadId, message }) => {
          if (!isSelectedThread(threadId)) {
            // A thread being opened keeps what arrives before its view; the view may be older (see openingThreadId).
            if (isCurrentProfile()) useAppStore.getState().holdOpeningMessage(threadId, message)
            return
          }
          // Held updates first, then a thought it follows hands its live text to the transcript, then the message (see liveTextStore).
          landMessage(message, messageUpdates.flush)
        },
        update: ({ threadId, message }) => {
          if (!isSelectedThread(threadId)) {
            if (isCurrentProfile()) useAppStore.getState().holdOpeningMessage(threadId, message)
            return
          }
          messageUpdates.push(threadId, message)
        },
        // Non-selected or legacy full-sync path (select/resnapshot use thread:view instead).
        snapshot: (snapshot) => {
          if (!isCurrentProfile()) return
          // The rows a turn changed land like single messages: never the transcript a thread being opened waits for.
          if (snapshot.partial) {
            if (!isSelectedThread(snapshot.threadId)) {
              for (const message of snapshot.messages) useAppStore.getState().holdOpeningMessage(snapshot.threadId, message)
              return
            }
            messageUpdates.flush()
            startTransition(() => applyThreadMessages(snapshot, profileId))
            return
          }
          // The whole transcript of the thread being opened (a thread of another computer sends it as soon as its stream
          // has it) shows that thread now; its agents and tasks come with the rest of its view.
          if (snapshot.replace && useAppStore.getState().openingThreadId === snapshot.threadId) {
            // It replaces what the window kept of the thread first, as for any thread not shown, so a row it no longer
            // has (an undo elsewhere, a reconnect) is not shown again from that copy.
            applyThreadMessages(snapshot, profileId)
            showView({ threadId: snapshot.threadId, messages: snapshot.messages, ...(snapshot.earlier ? { earlier: snapshot.earlier } : {}) })
            return
          }
          const selected = isSelectedThread(snapshot.threadId)
          if (selected) messageUpdates.flush()
          // Restore events replace retired rows; hydration snapshots retain a live tail.
          // The store checks selection/profile atomically, including a switch in flight.
          startTransition(() => applyThreadMessages(snapshot, profileId))
          if (selected) {
            hydrationReceived = true
            finishHydration()
          }
        },
      }),
      // Combined select/resnapshot payload: one store update for messages + agents + tasks.
      window.mousse.threads.onView(showView),
      // The thread the window opened on is on a computer that cannot be reached: the window opens, and the thread says
      // it could not be read, with Retry.
      window.mousse.threads.onViewFailed(({ threadId, reason, kind }) => {
        if (!isCurrentProfile() || !isSelectedThread(threadId)) return
        useAppStore.getState().failLoadedTranscript(threadId, reason, kind)
        hydrationReceived = true
        finishHydration()
      }),
      // Live agent/task registry updates for the selected thread (not the select path).
      window.mousse.agents.onUpdated(applyIfCurrent(setAgents)),
      window.mousse.tasks.onUpdated(applyIfCurrent(setTasks)),
      window.mousse.projects.onUpdated(applyIfCurrent(setProjects)),
      window.mousse.threads.onUpdated(applyThreadList),
      window.mousse.threads.onRow(applyThreadRow),
      // A save moved only threads' times: those rows move ("Needs me", recent threads, row ages) without a whole list.
      window.mousse.threads.onTouched?.(applyIfCurrent(useAppStore.getState().applyThreadTouches)) ?? (() => undefined),
      // Sidebar already calls switchToThread optimistically; this covers createAndSelect
      // and other main-driven selection without showing the previous transcript.
      // It is an echo (or, at launch, the thread restored): the workspace stays where the person left it, so a
      // window that opens on the Chats tab keeps showing Chats.
      window.mousse.threads.onSelected(applyIfCurrent(({ id }) => switchToThread(id, { keepWorkspace: true }))),
      window.mousse.threads.onActivity(applyIfCurrent(setThreadActivity)),
      // One thread's change, keyed: the other threads' entries are not sent, compared or copied.
      window.mousse.threads.onActivityDelta?.(applyIfCurrent(({ threadId, state }) => useAppStore.getState().setThreadActivityEntry(threadId, state))) ?? (() => undefined),
      // Keep the default provider current; subagent rows of threads on the default draw its logo.
      window.mousse.settings.onChanged(applyIfCurrent((settings) => {
        liveSettingsReceived = true
        applyExperimentalSettings(settings)
        const info = useAppStore.getState().appInfo
        const llmProvider = settings?.provider?.llmProvider ?? ''
        if (info && info.llmProvider !== llmProvider) setAppInfo({ ...info, llmProvider })
        setShortcuts(settings?.shortcuts ?? {})
        useAppStore.getState().setNotifyBotThreads(settings?.notifications?.botThreads === true)
        useAppStore.getState().setRunDefaults(normalizeRunSettings(settings?.runs))
        useAppStore.setState({ lastUsedModel: (settings?.provider && lastUsedChatModel(settings)) ?? null })
        useBugReportStore.getState().setSettings(settings?.errorReports)
      })),
      // A turn that ends shows with its last text, never a frame before it.
      // Only flush held transcript frames when the selected thread's own turn state changes;
      // background subagent turn updates must not break per-frame batching of the active chat.
      window.mousse.turn.onTurnState(applyIfCurrent((state) => {
        if (isSelectedThread(state.threadId)) messageUpdates.flush()
        setTurnState(state)
      })),
      window.mousse.turn.onTurnSnapshot(applyIfCurrent((snapshot) => {
        const current = useAppStore.getState()
        const active = current.activeThreadId
        if (active && Object.prototype.hasOwnProperty.call(snapshot, active) && !samePlainData(current.turnStates[active], snapshot[active])) {
          messageUpdates.flush()
        }
        setTurnSnapshot(snapshot)
      })),
      window.mousse.app.onNavigateMainView((view) => {
        if (view === 'browser' || view === 'terminal' || view === 'files' || view === 'git' || view === 'pullRequest') {
          openSurface(view)
          return
        }
        // The app menu asks for a view of the thread's panel: the thread's workspace shows it.
        useAppStore.getState().setSidebarMode('projects')
        setMainView(view)
        setMainAreaOpen(true)
      }),
      // A thread's notification was clicked: open that thread.
      window.mousse.app.onOpenThread(applyIfCurrent((threadId: string) => void selectThread(threadId))),
      // A thread the person is not looking at finished, needs them, or stopped.
      window.mousse.app.onThreadToast(applyIfCurrent(showThreadToast)),
      // A call of this window that named a thread of another computer reached something that happens only there.
      window.mousse.app.onLocalOnlyRefusal(applyIfCurrent(showLocalOnlyRefusal)),
      watchOpenedThreadToasts(),
      // The shown thread deleted anywhere (here, another window, the CLI, its expiry, its parent's delete): leave it.
      watchDeletedShownThread()
    ]

    // Subscribe before requesting the first selected-thread snapshot. Initial
    // hydration belongs to this bound window, rather than the base client.
    void window.mousse.threads.initialize().then(() => {
      hydrationFinished = true
      finishHydration()
    }).catch((error: unknown) => {
      // A window whose service connection is closing quits or reloads next; it shows nothing.
      if (isCurrentProfile() && !isSessionClosing(error)) setBootstrapError(errorText(error))
    })

    const stopFollowingThreads = followPushedList({
      refresh: () => { void refreshThreads() },
      fallbackMs: THREAD_LIST_FALLBACK_MS,
      window,
      document
    })

    return () => {
      disposed = true
      stopFollowingThreads()
      stopHoldingUpdates()
      unsubs.forEach((u) => u())
      messageUpdates.clear()
    }
  }, [
    applyThreadMessages,
    setAgents,
    setTasks,
    applyThreadView,
    setAppInfo,
    setShortcuts,
    setProjects,
    setThreads,
    switchToThread,
    setThreadActivity,
    setTurnState,
    setTurnSnapshot,
    setMainView,
    setMainAreaOpen,
    profileId,
    profileReady,
    bootstrapAttempt
  ])



  const applyResize = useCallback((clientX: number) => {
    const { kind } = resizeRef.current
    if (kind === 'threads') {
      const paneLeft = threadsPaneRef.current?.getBoundingClientRect().left
      if (paneLeft === undefined) return
      setThreadsSidebarWidth(Math.min(threadsSidebarMaxWidth(), Math.max(MIN_THREADS_SIDEBAR_WIDTH, clientX - paneLeft)))
      return
    }
    if (kind === 'main') {
      const row = conversationRow(sidebarRef.current)
      if (row) setMainAreaWidthRef.current(mainAreaWidthAtPointer(clientX, row))
    }
  }, [setThreadsSidebarWidth])

  // Both dividers are keyboard separators: Left/Right move 16px, Home/End go to the bounds.
  const onThreadsResizerKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = resizerKeyTarget(event.key, threadsSidebarWidth, MIN_THREADS_SIDEBAR_WIDTH, threadsSidebarMaxWidth())
    if (next === undefined) return
    event.preventDefault()
    setThreadsSidebarWidth(next)
  }

  const onMainResizerKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keys move the divider: Right widens the conversation, so it narrows the panel area.
    const row = conversationRow(sidebarRef.current)
    if (!row) return
    const { min, max } = mainAreaWidthBounds(row)
    const conversation = resizerKeyTarget(event.key, row.width - row.mainWidth, row.width - max, row.width - min)
    if (conversation == null) return
    event.preventDefault()
    setMainAreaWidth(row.width - conversation)
  }

  const flushResize = useCallback(() => {
    const { clientX, frame } = resizeRef.current
    if (frame !== null) cancelAnimationFrame(frame)
    resizeRef.current.frame = null
    resizeRef.current.clientX = null
    if (clientX !== null) applyResize(clientX)
  }, [applyResize])

  const queueResize = useCallback((clientX: number) => {
    resizeRef.current.clientX = clientX
    if (resizeRef.current.frame !== null) return
    resizeRef.current.frame = requestAnimationFrame(() => {
      resizeRef.current.frame = null
      const nextX = resizeRef.current.clientX
      resizeRef.current.clientX = null
      if (nextX !== null) applyResize(nextX)
    })
  }, [applyResize])

  const endResize = useCallback((pointerId?: number) => {
    if (!resizeRef.current.kind || (pointerId !== undefined && resizeRef.current.pointerId !== pointerId)) return
    flushResize()
    resizeRef.current.showTurns?.()
    resizeRef.current.showTurns = null
    resizeRef.current.kind = null
    resizeRef.current.pointerId = null
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    setResizing(null)
  }, [flushResize])

  const startResize = useCallback((kind: 'main' | 'threads', event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    resizeRef.current.showTurns?.()
    resizeRef.current.showTurns = skipTurnsOutOfSight()
    resizeRef.current.kind = kind
    resizeRef.current.pointerId = event.pointerId
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setResizing(kind)
    applyResize(event.clientX)
  }, [applyResize])

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      if (resizeRef.current.pointerId !== event.pointerId) return
      queueResize(event.clientX)
    }
    const onPointerEnd = (event: PointerEvent) => endResize(event.pointerId)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerEnd)
    window.addEventListener('pointercancel', onPointerEnd)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
      endResize()
    }
  }, [endResize, queueResize])



  return (

    <div className="app" data-sidebar-motion={sidebarAnimations ? undefined : 'off'} data-shimmer-motion={shimmerAnimations ? undefined : 'off'} data-overlay-active={overlayOpen} inert={overlayOpen} aria-hidden={overlayOpen}>

      <TitleBar />
      <LinuxWindowResizeHandles />

      <div className="app-content">

        {/* The closed sidebar peeks from its edge strip at once, or after a short rest anywhere on the rail. */}
        <NavigationRail key={`${profileId}:${bootstrapAttempt}`}
          onMouseEnter={threadsPeek.enterRail} onMouseLeave={threadsPeek.leaveRail} onPointerDown={threadsPeek.cancelIntent} />

        {profileReady && (automationsMounted
          ? <Suspense fallback={<div className="automations-page" hidden={!automationsOpen} />}><AutomationsPage /></Suspense>
          : <div className="automations-page" hidden={!automationsOpen} />)}
        {profileReady && usageOpen && <div className="usage-rail-page">
          <ChatWallpaper on="page" />
          <Suspense fallback={null}><SubscriptionUsagePage key={profileId} onClose={() => setUsageOpen(false)} /></Suspense>
        </div>}
        {profileReady && extensionsOpen && <div className="extensions-rail-page">
          <Suspense fallback={null}><ExtensionsPage key={profileId} /></Suspense>
        </div>}
        <div className="app-workspace" data-workspace-swap={workspaceSwap ?? undefined} data-inbox-thread={inboxThread || undefined} style={{ display: railPageOpen && !inboxThread ? 'none' : 'flex', flex: 1, minWidth: 0, minHeight: 0 }}>
        {!workspaceShown && <WorkspaceLoading
          error={openingError}
          onRetry={retryBootstrap}
          gitSetup={gitSetup}
          onInstallGit={installGit}
          sidebarWidth={threadsSidebarOpen ? threadsSidebarWidth : undefined}
        />}

        {/* Profile-scoped panels need the trusted binding before their mount effects run. Before it, the warm start shows
            the sidebar (inert) and the conversation as they were, and asks the service nothing. */}
        {workspaceShown && <>
          <SlidingThreadsPane
            open={threadsSidebarOpen && !inboxThread}
            width={threadsSidebarWidth}
            paneRef={threadsPaneRef}
            resizing={resizing === 'threads'}
            resizer={<div
              className="resizer resizer-threads"
              onPointerDown={(event) => startResize('threads', event)}
              onKeyDown={onThreadsResizerKey}
              onDoubleClick={() => setThreadsSidebarWidth(Math.min(DEFAULT_THREADS_SIDEBAR_WIDTH, threadsSidebarMaxWidth()))}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize threads sidebar"
              aria-valuenow={Math.round(threadsSidebarWidth)}
              aria-valuemin={MIN_THREADS_SIDEBAR_WIDTH}
              aria-valuemax={MAX_THREADS_SIDEBAR_WIDTH}
            />}
          >
            <ThreadsSidebar />
          </SlidingThreadsPane>

        {!threadsSidebarOpen && !inboxThread && (
          <>
            <div
              className="threads-sidebar-edge-trigger"
              aria-hidden="true"
              onMouseEnter={threadsPeek.show}
            />
              <SlidingThreadsPane
                open={threadsPeek.open}
                width={threadsSidebarWidth}
                overlay
                onMouseEnter={threadsPeek.show}
                onMouseLeave={threadsPeek.scheduleClose}
              >
                <ThreadsSidebar />
              </SlidingThreadsPane>
          </>
        )}



        <aside
          ref={sidebarRef}
          className={`sidebar${!panelShown ? ' sidebar-full' : ''}${panelClosing ? ' sidebar-panel-closing' : ''}`}
          style={layoutMode === 'chats' && !botThread ? { display: 'none' } : undefined}
        >
          {inboxThread && <RunStrip />}
          {botThread && profileReady && <Suspense fallback={null}><BotThreadHeader botId={botThread.botId} threadId={botThread.threadId} /></Suspense>}
          <KeepMounted active={!usageOpen} className="keep-mounted-pane">
          {workspaceReady ? <OrchestratorChat key={profileId} />
            : gitSetup ? <WorkspaceLoading conversationOnly gitSetup={gitSetup} onInstallGit={installGit} onRetry={retryBootstrap} />
              : warmShown ? <WarmChat error={openingError} onRetry={retryBootstrap} />
              : <WorkspaceLoading conversationOnly error={openingError} onRetry={retryBootstrap} />}

          </KeepMounted>
          {/* From the warm start on: the conversation column keeps the card's room from the first frame. */}
          {workspaceShown && <ThreadSideCard />}
          {profileReady && <QuickActionEditorHost />}
        </aside>



        {/* The conversation pane is hidden here, so a failed workspace load shows in this pane's place. */}
        {layoutMode === 'chats' && !profileReady && <WorkspaceLoading conversationOnly error={openingError} onRetry={retryBootstrap} />}
        {/* A bot's panel full screen takes the chat's place: the chat stays mounted behind it. */}
        {layoutMode === 'chats' && profileReady && <KeepMounted active={!usageOpen && !botThread && !botFullScreen} className="keep-mounted-pane">
          {openingError
            ? <WorkspaceLoading conversationOnly error={openingError} onRetry={retryBootstrap} />
            : <Suspense fallback={null}><ChatWorkspace key={profileId} /></Suspense>}
        </KeepMounted>}

        {panelShown && !botFullScreen && (
          <div
            className={`resizer ${resizing === 'main' ? 'active' : ''}`}
            onPointerDown={(event) => startResize('main', event)}
            onKeyDown={onMainResizerKey}
            onDoubleClick={() => setMainAreaWidth(null)}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize panels"
            // The panel area's saved width in pixels (null: the default); the layout clamps it to the window.
            aria-valuenow={mainAreaWidth ?? undefined}
          />
        )}

        {/* Keep terminal PTYs mounted when the pane is collapsed. */}
        <KeepMounted as="main" data-mousse="panel" active={panelShown} preserveLayout className={`main-area${panelClosing ? ' is-closing' : ''}${botFullScreen ? ' is-fullscreen' : ''}`}
          // Beside it: the threads sidebar and its divider when open (the Runs list sits outside the workspace), and the 1px divider before it.
          style={mainAreaStyle(mainAreaWidth, (threadsSidebarOpen && !inboxThread ? threadsSidebarWidth + 1 : 0) + 1)}>
          {/* Before the binding the panel area only keeps its width, so the conversation does not move when it fills. */}
          {profileReady && <MainViewTabs botTarget={botTarget?.botId ?? null} />}
          {profileReady && <MainViewPanel open={panelShown} closing={panelClosing} botTarget={botTarget?.botId ?? null} />}
        </KeepMounted>
        </>}
        </div>

      </div>

      <CommandPalette />
      <NewProjectDialog />
      <SelectionReplyButton />
      <ThreadRenameDialog />
      {/* New bot opens from the Chats sidebar, which can show while the pane is on Projects (after a restart). */}
      {profileReady && newBotOpen && <Suspense fallback={null}><NewBotDialogHost /></Suspense>}
      {/* New chat or group and a bot's dialogs open from the Chats sidebar too, which can show beside a thread. */}
      {profileReady && (newChatOpen || botDialogOpen) && <Suspense fallback={null}><ChatDialogsHost /></Suspense>}

      {/* A `mousse://pair` link that opened Mousse: the profile that joins, then Enter link. */}
      {profileReady && <PairLinkHost />}
      {profileReady && (
        <NativeBrowserPip
          panelOpen={panelOpen}
          panelClosing={panelClosing}
          blocked={overlayOpen || usageOpen || extensionsOpen || (automationsOpen && !inboxThread)}
          threadAvailable={layoutMode === 'projects' || botThread !== null}
          botTarget={botTarget}
        />
      )}
      <ToastHost />
      <RemoteUpdateToast />
      <WhatsNewModal />
      <BugReportDialogHost />

    </div>

  )

}
