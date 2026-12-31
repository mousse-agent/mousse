import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PROJECT_SHELL_AGENT_ID, isProjectShellAgentId } from '../../shared/types'
import { isQualifiedId } from '../../shared/threadRef'
import { useFilesRoot } from '../hooks/useActiveProjectPath'
import { createTerminalView, offScreen, type TerminalSize, type TerminalView } from '../lib/terminalView'
import { threadForTerminal } from '../lib/executeQuickAction'
import { isUnmadeChat, shownServiceThread } from '../lib/newChats'
import { composerWorkspaceFor, isNewEmptyThread } from '../lib/newThread'
import { useAppStore } from '../stores/appStore'
import {
  terminalListNoticeFor,
  terminalNoticeFor,
  type TerminalNotice
} from '../utils/terminalSession'
import { DelayedLoader } from './ui/DelayedLoader'
import { errorText } from '../lib/errorText'
import { attachedTerminalClosed, localCheckoutPath, terminalRoute, terminalRunsElsewhere } from '../lib/localTabs'

/**
 * True when the tab's thread is the shown new chat on this computer: its composer pick (project, worktree) is applied
 * before its terminal starts.
 */
function opensWithComposerPick(threadId: string): boolean {
  const state = useAppStore.getState()
  if (state.activeThreadId !== threadId) return false
  const thread = state.threads.find((entry) => entry.id === threadId)
  if (!isNewEmptyThread(threadId, thread, state.messages.length)) return false
  return !composerWorkspaceFor(state.composerWorkspaceDrafts[threadId], thread, state.projects).node
}

interface TerminalInstance {
  view: TerminalView
  /** The terminal's thread, which a terminal on another computer is reached by; none for a shell on this computer. */
  threadId?: string
  /** Found running on the thread's computer (`ProjectTerminalTab.attached`): its tab closing does not stop it. */
  attached: boolean
}

/** How often the terminals of a thread of another computer are listed while its Terminal panel is on screen. */
const OWNER_TERMINALS_POLL_MS = 5000

/**
 * Where a shell on this computer starts in a thread of another computer: this computer's checkout of the thread's
 * repository, else none, which opens it in the home folder. Never the other computer's folder.
 */
function localShellFolder(threadId: string | null): string | undefined {
  const state = useAppStore.getState()
  const projectId = state.threads.find((thread) => thread.id === threadId)?.projectId
  return localCheckoutPath(state.projects, projectId)
}

export function ProjectTerminalPanel() {
  const { root: filesRoot } = useFilesRoot()
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  // A chat the service has not made yet has no folder: its terminal waits while the first message makes it. One whose
  // message did not go is made for its terminal, as a new chat's thread is (`threadForTerminal`).
  const madeThreadId = useAppStore(shownServiceThread)
  const beingMade = useAppStore((s) => isUnmadeChat(s, s.activeThreadId) && Boolean(s.newChats[s.activeThreadId!]?.sending || isQualifiedId(s.activeThreadId!)))
  // A thread of another computer starts its terminal in its own folder there: this window names none, so the panel
  // waits for no folder, and never offers that computer's path as a folder here.
  const remoteThread = Boolean(madeThreadId && isQualifiedId(madeThreadId))
  const terminalCwd = remoteThread || beingMade ? '' : filesRoot
  const ready = remoteThread || Boolean(terminalCwd)
  const mainView = useAppStore((s) => s.mainView)
  // The other computers' terminals are listed only while someone can see the list.
  const mainAreaOpen = useAppStore((s) => s.mainAreaOpen)
  const tabs = useAppStore((s) => s.projectTerminalTabs)
  const activeByThread = useAppStore((s) => s.activeProjectTerminalTabByThread)
  const addProjectTerminalTab = useAppStore((s) => s.addProjectTerminalTab)
  const setActiveProjectTerminalTab = useAppStore((s) => s.setActiveProjectTerminalTab)
  const updateProjectTerminalTab = useAppStore((s) => s.updateProjectTerminalTab)

  const containerRef = useRef<HTMLDivElement>(null)
  const instancesRef = useRef<Map<string, TerminalInstance>>(new Map())
  const spawningRef = useRef<Set<string>>(new Set())
  const activePtyRef = useRef<string | null>(null)
  // The newest `mountTerminal`, for the list of another computer's terminals (its effect is set up before it).
  const mountRef = useRef<(tabId: string, ptyId: string) => void>(() => {})
  const fitFrameRef = useRef<number | null>(null)
  // Why a tab has no shell, by tab. A tab that failed to start waits for Retry instead of trying again on every change.
  const [notices, setNotices] = useState<Record<string, TerminalNotice>>({})
  const failedRef = useRef<Set<string>>(new Set())
  const setTabNotice = useCallback((tabId: string, next: TerminalNotice | null) => {
    if (next) failedRef.current.add(tabId)
    else failedRef.current.delete(tabId)
    setNotices(({ [tabId]: _old, ...rest }) => (next ? { ...rest, [tabId]: next } : rest))
  }, [])
  // Terminals another of the user's computers has open on this thread (this computer's own thread only).
  const [holders, setHolders] = useState<Array<{ ptyId: string; name: string }>>([])
  // Stops in flight or failed, by terminal. A holder leaves the list only when its Stop succeeds.
  const [holderStops, setHolderStops] = useState<Record<string, { busy: boolean; error?: string }>>({})
  // Why the terminals already running on the thread's computer are not shown (the list was refused or not answered).
  const [listNotice, setListNotice] = useState<TerminalNotice | null>(null)
  // Lists them again now (Retry); a no-op while no thread of another computer is on screen.
  const listOwnerRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (mainView !== 'terminal' || !mainAreaOpen || !madeThreadId || isQualifiedId(madeThreadId)) {
      setHolders([])
      return
    }
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const list = await window.mousse.pty.list()
        if (!cancelled)
          setHolders(list.flatMap((entry) => (entry.heldBy ? [{ ptyId: entry.ptyId, name: entry.heldBy.name }] : [])))
      } catch {
        /* the list is a courtesy: a failed read shows nothing */
      }
    }
    void load()
    const timer = setInterval(() => void load(), 5000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [mainView, mainAreaOpen, madeThreadId])

  // A thread of another computer: the terminals already running there (opened in that computer's window, or from
  // another device) are shown beside this window's own, each in a tab that reads its stream. Listing them starts no
  // shell; a terminal some tab here already shows is not added again, and one whose tab was closed here stays closed.
  useEffect(() => {
    if (mainView !== 'terminal' || !mainAreaOpen || !madeThreadId || !isQualifiedId(madeThreadId)) return
    const threadId = madeThreadId
    let cancelled = false
    // Each list (a poll, a Retry) takes the next number; an answer to an older one than the newest answered is stale.
    let started = 0
    let answered = 0
    const load = async (): Promise<void> => {
      const mine = ++started
      const current = (): boolean => {
        if (cancelled || mine < answered || useAppStore.getState().activeThreadId !== threadId) return false
        answered = mine
        return true
      }
      let list: Awaited<ReturnType<typeof window.mousse.pty.list>>
      try {
        list = await window.mousse.pty.list(threadId)
      } catch (error) {
        // An offline computer, or one where this one doesn't have Full: the terminals opened here still work, and a line
        // says why the ones running there are missing, with Retry. The next list tries again on its own too.
        if (current()) setListNotice(terminalListNoticeFor(error))
        return
      }
      if (!current()) return
      setListNotice(null)
      const found = list
        .filter((entry) => isProjectShellAgentId(entry.agentId) && !attachedTerminalClosed(threadId, entry.ptyId))
        .map((entry) => entry.ptyId)
      for (const { tabId, ptyId } of useAppStore.getState().addAttachedTerminalTabs(threadId, found)) {
        // Shown at once: what it printed before arrives once, as soon as the stream is read (`AttachedTerminals`).
        mountRef.current(tabId, ptyId)
      }
    }
    void load()
    listOwnerRef.current = () => void load()
    const timer = setInterval(() => void load(), OWNER_TERMINALS_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
      listOwnerRef.current = () => {}
      setListNotice(null)
    }
  }, [mainView, mainAreaOpen, madeThreadId])

  // What was said about one thread's terminal is not said about another's.
  useEffect(() => {
    failedRef.current.clear()
    setNotices({})
    setHolderStops({})
  }, [activeThreadId])

  const stopHolder = useCallback((ptyId: string) => {
    setHolderStops((stops) => ({ ...stops, [ptyId]: { busy: true } }))
    window.mousse.pty.kill(ptyId, activeThreadId ?? undefined).then(() => {
      setHolders((held) => held.filter((entry) => entry.ptyId !== ptyId))
      setHolderStops(({ [ptyId]: _done, ...rest }) => rest)
    }, (error: unknown) => {
      setHolderStops((stops) => ({ ...stops, [ptyId]: { busy: false, error: errorText(error) } }))
    })
  }, [activeThreadId])

  const threadKey = activeThreadId ?? '__standalone__'
  const visibleTabs = useMemo(
    () => tabs.filter((tab) => tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null),
    [activeThreadId, tabs]
  )
  const requestedActiveId = activeByThread[threadKey]
  const activeTab = visibleTabs.find((tab) => tab.id === requestedActiveId) ?? visibleTabs[0] ?? null
  const activeTabId = activeTab?.id ?? null
  const activePtyId = activeTab?.ptyId ?? null
  const notice = activeTabId ? notices[activeTabId] ?? null : null

  const unmountTerminal = useCallback((ptyId: string) => {
    const inst = instancesRef.current.get(ptyId)
    if (!inst) return

    inst.view.dispose()
    instancesRef.current.delete(ptyId)
  }, [])

  const fitTerminal = useCallback((ptyId: string, focus = true) => {
    if (!instancesRef.current.has(ptyId)) return

    if (fitFrameRef.current !== null) {
      cancelAnimationFrame(fitFrameRef.current)
    }

    fitFrameRef.current = requestAnimationFrame(() => {
      fitFrameRef.current = null
      // Looked up again: the terminal may have ended, or another tab been shown, since the frame was asked for.
      const inst = instancesRef.current.get(ptyId)
      if (!inst || inst.view.disposed || activePtyRef.current !== ptyId) return
      inst.view.fit()
      if (focus) inst.view.focus()
    })
  }, [])

  const focusTerminal = useCallback((ptyId: string) => {
    fitTerminal(ptyId, true)
  }, [fitTerminal])

  /** The view of a tab's terminal, before it has a shell: shown when its tab is. */
  const openView = useCallback((tabId: string, shown: boolean): TerminalView | undefined => {
    if (!containerRef.current) return undefined
    const tab = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
    const view = createTerminalView({
      // Only the shown terminal refits; a hidden one has no size and refits when it is shown.
      refitOnAppearance: () => view.wrapper.style.display !== 'none',
      takesFiles: () => !tab || !terminalRunsElsewhere(tab)
    })
    view.wrapper.style.display = shown ? 'block' : 'none'
    view.wrapper.dataset.tabId = tabId
    view.mount(containerRef.current)
    return view
  }, [])

  /** Shows shell `ptyId` in the tab: in `started`, the view it was just started for, else in a new one. */
  const mountTerminal = useCallback(
    (tabId: string, ptyId: string, started?: { view: TerminalView; size: TerminalSize }) => {
      // A terminal reattached after the panel remounts (a reload, a profile switch) may already be the active one:
      // the effect that shows the active terminal has run by then, so it is shown here or it stays blank.
      const shown = activePtyRef.current === ptyId
      const view = instancesRef.current.has(ptyId) || !containerRef.current ? undefined : started?.view ?? openView(tabId, shown)
      if (!view) return started?.view.dispose()

      const tab = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
      const threadId = tab ? terminalRoute(tab) : undefined
      view.wrapper.dataset.ptyId = ptyId
      instancesRef.current.set(ptyId, { view, threadId, attached: tab?.attached === true })
      view.connect({
        ptyId,
        ...(started ? { size: started.size } : {}),
        write: (data) => window.mousse.pty.write(ptyId, data, threadId),
        resize: (cols, rows, use) => window.mousse.pty.resize(ptyId, cols, rows, use, threadId),
        outputSince: (afterSequence) => window.mousse.pty.outputSince(ptyId, afterSequence, threadId),
        onExit: () => {
          // What it printed stays on screen until the tab closes or starts another shell.
          view.disconnect()
          useAppStore.getState().updateProjectTerminalTab(tabId, { exited: true })
        }
      })
      if (shown) fitTerminal(ptyId, false)
    },
    [fitTerminal, openView]
  )
  mountRef.current = mountTerminal

  const spawnShellForTab = useCallback(
    async (tabId: string) => {
      if (spawningRef.current.has(tabId)) return
      let tab = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
      const remoteTab = Boolean(tab && terminalRunsElsewhere(tab))
      // A shell on this computer shown in a thread of another computer starts in this computer's checkout, or home.
      const localInRemote = Boolean(tab?.local && tab.ownerThreadId && isQualifiedId(tab.ownerThreadId))
      let cwd = remoteTab
        ? undefined
        : localInRemote ? tab!.cwd || localShellFolder(tab!.ownerThreadId) : tab?.cwd || terminalCwd || undefined
      if (!tab || (!cwd && !remoteTab && !localInRemote)) return
      spawningRef.current.add(tabId)
      let view: TerminalView | undefined

      try {
        if (tab.ptyId) {
          // A terminal found running there is let go of here, never stopped: its Restart opens a new one of this window,
          // and this computer stops reading the old one.
          if (tab.attached) void window.mousse.pty.detach(tab.ptyId, terminalRoute(tab)).catch(() => {})
          else if (!tab.exited) await window.mousse.pty.kill(tab.ptyId, terminalRoute(tab)).catch(() => {})
          unmountTerminal(tab.ptyId)
          updateProjectTerminalTab(tabId, { ptyId: null, exited: false })
        }

        // A new chat runs where the composer says (a project, a worktree) only once that pick is applied, as the first
        // send does; until then it is a thread with no folder. Apply it first, so the terminal starts in that project's
        // folder. Until work starts there, the service opens it in the project folder and leaves the checkout free.
        if (tab.ownerThreadId && !isQualifiedId(tab.ownerThreadId) && opensWithComposerPick(tab.ownerThreadId)) {
          const state = useAppStore.getState()
          const from = tab.ownerThreadId
          const moveTab = (threadId: string): void => {
            useAppStore.getState().updateProjectTerminalTab(tabId, { ownerThreadId: threadId })
            useAppStore.getState().setActiveProjectTerminalTab(threadId, tabId)
          }
          const threadId = await threadForTerminal(state.profileId, moveTab)
          if (!threadId) return
          if (threadId !== from) moveTab(threadId)
          tab = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
          if (!tab) return
          // The folder read for the draft is not the new thread's: the service picks the thread's own.
          cwd = undefined
        }

        // Laid out before its shell starts, so the shell and what runs in it start at the size they are shown at.
        const owner = useAppStore.getState().activeProjectTerminalTabByThread[useAppStore.getState().activeThreadId ?? '__standalone__']
        view = openView(tabId, owner === tabId)
        if (!view) return
        const size = view.size()
        const { ptyId } = await window.mousse.pty.create({
          agentId: `${PROJECT_SHELL_AGENT_ID}:${tabId}`,
          ...size,
          ...(cwd ? { cwd } : {}),
          // The tab's own thread, not whichever thread the window shows now; a tab kept in every thread has none, and
          // neither has a shell on this computer, which is no thread's, here or there.
          threadId: tab.local ? null : tab.ownerThreadId,
          // A quick action's terminal: agents are told what runs in it by the action's name.
          ...(tab.quickAction ? { label: tab.quickAction } : {})
        })
        // The tab closed while its shell started: nothing would show it.
        if (!useAppStore.getState().projectTerminalTabs.some((entry) => entry.id === tabId))
          return void window.mousse.pty.kill(ptyId, terminalRoute(tab)).catch(() => {})
        setTabNotice(tabId, null)
        updateProjectTerminalTab(tabId, { ptyId, ...(cwd ? { cwd } : {}), exited: false, ...(tab.attached ? { attached: undefined } : {}) })
        mountTerminal(tabId, ptyId, { view, size })
        view = undefined
        const state = useAppStore.getState()
        const key = state.activeThreadId ?? '__standalone__'
        if (state.activeProjectTerminalTabByThread[key] === tabId) {
          focusTerminal(ptyId)
        }
      } catch (error) {
        // The tab says why it has no shell (the thread is busy, the computer is offline) and waits for Retry.
        setTabNotice(tabId, terminalNoticeFor(error))
      } finally {
        view?.dispose()
        spawningRef.current.delete(tabId)
      }
    },
    [terminalCwd, unmountTerminal, updateProjectTerminalTab, openView, mountTerminal, focusTerminal, setTabNotice]
  )

  /**
   * When opening/switching to a tab, detect stale PTY ids (main process restarted or
   * session died without an exit event reaching this renderer) and recreate safely.
   * A tab whose shell ended keeps what it shows: only Restart shell starts another.
   */
  const reconcileTabSession = useCallback(
    async (tabId: string) => {
      if (mainView !== 'terminal' || beingMade) return
      if (spawningRef.current.has(tabId) || failedRef.current.has(tabId)) return

      const tab = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
      if (!tab || tab.exited || (!tab.cwd && !terminalCwd && !(tab.ownerThreadId && isQualifiedId(tab.ownerThreadId)))) return
      if (tab.ownerThreadId !== activeThreadId && tab.ownerThreadId !== null) return

      let isAlive = false
      let unanswered = false
      if (tab.ptyId) {
        try {
          isAlive = await window.mousse.pty.isAlive(tab.ptyId, terminalRoute(tab))
        } catch {
          isAlive = false
          unanswered = true
        }
        // The tab changed while the check ran (its terminal ended, or was replaced): this reply is about a gone terminal.
        const now = useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tabId)
        if (!now || now.exited || now.ptyId !== tab.ptyId) return
      }
      // A terminal on another computer that did not answer (offline, a timeout), whether this window opened it or found
      // it there, keeps its tab and terminal: its stream is read again when the computer is back (`AttachedTerminals`),
      // and the next list finds it in this tab. Nothing is stopped or started meanwhile.
      if (terminalRunsElsewhere(tab) && tab.ptyId && unanswered) {
        if (!instancesRef.current.has(tab.ptyId)) mountTerminal(tab.id, tab.ptyId)
        return
      }
      // A terminal found running there that its computer says is gone ended there: it is not started again from here.
      if (tab.attached && tab.ptyId && !isAlive) {
        instancesRef.current.get(tab.ptyId)?.view.disconnect()
        updateProjectTerminalTab(tabId, { exited: true })
        return
      }
      if (tab.ptyId && isAlive) {
        if (!instancesRef.current.has(tab.ptyId)) mountTerminal(tab.id, tab.ptyId)
        return
      }
      await spawnShellForTab(tabId)
    },
    [
      terminalCwd,
      mainView,
      activeThreadId,
      beingMade,
      mountTerminal,
      updateProjectTerminalTab,
      spawnShellForTab
    ]
  )

  const handleAddTab = useCallback(() => {
    if (!ready) return
    const tabId = addProjectTerminalTab(activeThreadId)
    void spawnShellForTab(tabId)
  }, [addProjectTerminalTab, activeThreadId, ready, spawnShellForTab])

  useEffect(() => {
    const live = new Set(tabs.flatMap((tab) => (tab.ptyId ? [tab.ptyId] : [])))
    for (const ptyId of instancesRef.current.keys()) {
      if (live.has(ptyId)) continue
      const instance = instancesRef.current.get(ptyId)
      unmountTerminal(ptyId)
      // A terminal this window found running on the thread's computer keeps running there when its tab closes here.
      if (!instance?.attached) void window.mousse.pty.kill(ptyId, instance?.threadId).catch(() => {})
    }
  }, [tabs, unmountTerminal])

  useEffect(() => {
    if (activeTab && requestedActiveId !== activeTab.id) {
      setActiveProjectTerminalTab(activeThreadId, activeTab.id)
    }
  }, [activeTab?.id, activeThreadId, requestedActiveId, setActiveProjectTerminalTab])

  useEffect(() => {
    if (mainView !== 'terminal' || !ready) return
    for (const tab of tabs) {
      if (tab.ownerThreadId === activeThreadId || tab.ownerThreadId === null) {
        void reconcileTabSession(tab.id)
      }
    }
  }, [tabs, ready, mainView, activeThreadId, reconcileTabSession])

  useEffect(() => {
    if (activePtyRef.current === activePtyId) return
    activePtyRef.current = activePtyId

    const container = containerRef.current
    if (!container) return

    for (const wrapper of container.querySelectorAll('.xterm-wrapper')) {
      const el = wrapper as HTMLElement
      el.style.display = el.dataset.ptyId === activePtyId ? 'block' : 'none'
    }

    if (activePtyId) {
      focusTerminal(activePtyId)
    }
  }, [activePtyId, focusTerminal])

  useEffect(() => {
    if (mainView !== 'terminal') return
    if (activeTabId) {
      void reconcileTabSession(activeTabId)
    }
    if (activePtyId) {
      focusTerminal(activePtyId)
    }
  }, [mainView, mainAreaOpen, activeTabId, activePtyId, focusTerminal, reconcileTabSession])

  useEffect(() => {
    if (mainView !== 'terminal' || !activePtyId) return

    const handleResize = () => fitTerminal(activePtyId, false)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [mainView, activePtyId, fitTerminal])

  // The pane is revealed (the panel opens again, its tab is picked, a bot's view gives way to the thread's) or resized:
  // the shown terminal takes the size it has now. Kept-mounted panes change `hidden`/`inert` rather than unmount.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !activePtyId) return
    let wasOff = offScreen(container)
    const check = (): void => {
      const off = offScreen(container)
      if (!off && wasOff) fitTerminal(activePtyId, false)
      wasOff = off
    }
    const sizes = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => { if (!offScreen(container)) fitTerminal(activePtyId, false) })
      : null
    sizes?.observe(container)
    // Only the pane and the elements holding it can hide it: each is watched alone, never the page's whole tree, so
    // work elsewhere (chat, other panes, the xterm's own drawing) costs nothing here.
    const attributes = new MutationObserver(check)
    for (let node: HTMLElement | null = container; node; node = node.parentElement) {
      attributes.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert', 'style'] })
    }
    return () => {
      sizes?.disconnect()
      attributes.disconnect()
    }
  }, [activePtyId, fitTerminal])

  useEffect(() => {
    return () => {
      if (fitFrameRef.current !== null) {
        cancelAnimationFrame(fitFrameRef.current)
      }
      // The panel going away (a profile switch, a reload of the view) ends only what shows the terminals: their shells go
      // on, and a remount shows them again with their recent output.
      for (const inst of instancesRef.current.values()) inst.view.dispose()
      instancesRef.current.clear()
    }
  }, [])

  return (
    <div className="terminal-panel project-terminal-panel">
      {holders.map((holder) => {
        const stop = holderStops[holder.ptyId]
        return (
          <div key={holder.ptyId} className="terminal-remote-holder" role="status">
            <span>{holder.name} has a terminal open on this thread.</span>
            {stop?.error && <span className="terminal-remote-holder-error" role="alert" title={stop.error}>Couldn’t stop it</span>}
            <button
              type="button"
              className="btn"
              disabled={stop?.busy}
              onClick={() => stopHolder(holder.ptyId)}
            >
              {stop?.error ? 'Retry' : 'Stop'}
            </button>
          </div>
        )
      })}
      {listNotice && (
        <div className="terminal-remote-holder" role="status">
          <span>{listNotice.hint ? `${listNotice.message} ${listNotice.hint}` : listNotice.message}</span>
          <button type="button" className="btn" onClick={() => listOwnerRef.current()}>
            Retry
          </button>
        </div>
      )}
      <div
        className={`terminal-container${visibleTabs.length === 0 ? ' terminal-container-empty' : ''}`}
        ref={containerRef}
      >
        {!ready && (
          <div className="terminal-empty">
            <DelayedLoader label="Loading terminal" />
          </div>
        )}
        {notice && activeTab && (
          <div className="terminal-empty" role="status">
            <p>{notice.message}</p>
            {notice.hint && <p>{notice.hint}</p>}
            <button
              type="button"
              className="btn"
              onClick={() => {
                setTabNotice(activeTab.id, null)
                void spawnShellForTab(activeTab.id)
              }}
            >
              Retry
            </button>
          </div>
        )}
        {ready && visibleTabs.length === 0 && !notice && (
          <div className="terminal-empty">
            <p>No terminals open</p>
            <button type="button" className="btn btn-primary" onClick={handleAddTab}>
              New terminal
            </button>
          </div>
        )}
      </div>
      {activeTab?.exited && ready && (
        <div className="terminal-ended">
          <span>Shell exited</span>
          <button
            type="button"
            className="btn"
            onClick={() => void spawnShellForTab(activeTab.id)}
          >
            Restart shell
          </button>
        </div>
      )}
    </div>
  )
}
