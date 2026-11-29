import { runWithToast } from '../lib/actionToast'
import { useEffect, useState } from 'react'
import { Edit, FolderPlus, Info, PanelLeft, PanelRightClose, PanelRightOpen } from '../lib/icons'
import { useShortcutTitle } from '../commands/commandRegistry'
import { createAndSelectThread } from '../lib/threadActions'
import { useChatsStore } from '../stores/chatsStore'
import { WindowCaptionButtons } from './WindowCaptionButtons'
import { TitleBarNav } from './TitleBarNav'
import { NewThreadPicker } from './NewThreadPicker'
import { IconButton } from './IconButton'
import {
  applySideCardToggle,
  nextSideCardToggleState,
  sideCardButtonTitle,
  useSideCardMode,
  useSideCardUnavailable,
  useSideCardVisible
} from './sideCard/sideCardLogic'
import { useAppStore } from '../stores/appStore'
import { useNeedsMeCounts } from '../lib/needsMe'
import { useMainAreaAvailable } from '../lib/mainAreaAvailable'
import { needsMeLabel } from '../../shared/threadAttention'
import { channelForVersion } from '../../shared/updates'
import stableLogoIcon from '../assets/mousse_logo_icon.svg'
import nightlyLogoIcon from '../assets/mousse_logo_icon_nightly.webp'

/** Set at build time from package.json (electron.vite.config.ts). */
declare const __MOUSSE_VERSION__: string | undefined
const BUILD_VERSION = typeof __MOUSSE_VERSION__ === 'string' ? __MOUSSE_VERSION__ : ''
const logoIcon = channelForVersion(BUILD_VERSION) === 'nightly' ? nightlyLogoIcon : stableLogoIcon

export function TitleBar() {
  const threadsSidebarOpen = useAppStore((s) => s.threadsSidebarOpen)
  const setThreadsSidebarOpen = useAppStore((s) => s.setThreadsSidebarOpen)
  const mainAreaOpen = useAppStore((s) => s.mainAreaOpen)
  const setMainAreaOpen = useAppStore((s) => s.setMainAreaOpen)
  const sideCardVisible = useSideCardVisible()
  const sideCardMode = useSideCardMode()
  const sideCardUnavailable = useSideCardUnavailable()
  const needsMe = useNeedsMeCounts()
  const needsMeCount = needsMe.threads + needsMe.bots
  // The sidebar shows who needs the person; while it is closed, its toggle carries the count.
  const showBadge = !threadsSidebarOpen && needsMeCount > 0
  // The dock or taskbar carries the same count while the window is in the background.
  useEffect(() => {
    void window.mousse?.app?.setAttentionCount?.(needsMeCount)?.catch(() => undefined)
  }, [needsMeCount])
  // In the Chats tab, New starts an agent chat. Search is in the navigation rail.
  const chatsMode = useAppStore((s) => s.sidebarMode === 'chats')
  // New thread asks which project first; with none to pick from, or the picker off, it starts the thread at once.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false)
  const hasProjects = useAppStore((s) => s.projects.length > 0)
  // Settings → General → Threads can turn the picker off, back to one click.
  const pickerOn = useAppStore((s) => s.newThreadPicker)
  const sidebarLabel = threadsSidebarOpen ? 'Hide sidebar' : showBadge ? `Show sidebar · ${needsMeLabel(needsMe.threads, needsMe.bots)}` : 'Show sidebar'
  const sidebarTitle = useShortcutTitle(sidebarLabel, 'sidebar.toggle')
  const newThreadTitle = useShortcutTitle('New thread', 'thread.new')
  const addProjectTitle = useShortcutTitle('Add project', 'project.open')
  const detailsTitle = useShortcutTitle('Thread details', 'sideCard.toggle')
  // A disabled button explains why instead of offering its key.
  const sideCardTitle = sideCardUnavailable ? sideCardButtonTitle(sideCardUnavailable) : detailsTitle
  // Chats and bots have no app panel beside them, so the button would do nothing there.
  const panelAvailable = useMainAreaAvailable()
  const panelLabel = mainAreaOpen ? 'Hide panel' : 'Show panel'
  const panelTitle = useShortcutTitle(panelLabel, 'mainArea.toggle')

  const toggleSideCard = () => {
    const { sideCardOn, mainAreaOpen, sideCardOverlayOpen } = useAppStore.getState()
    applySideCardToggle(nextSideCardToggleState(sideCardVisible, { sideCardOn, mainAreaOpen, sideCardOverlayOpen }, sideCardMode))
  }

  return (
    <>
    <header data-mousse="titlebar" className="titlebar">
      {/* Double-click maximize is handled natively by -webkit-app-region: drag.
          Do not also call maximize() here — that toggles and undoes the OS maximize. */}
      <div className="titlebar-drag">
        <div className="titlebar-left">
          {/* The logo and the word are part of the drag area; the actions follow them. */}
          <div className="titlebar-brand">
            <img
              className="titlebar-logo-icon"
              src={logoIcon}
              alt=""
              aria-hidden="true"
              draggable={false}
            />
            <span
              className={`titlebar-title${threadsSidebarOpen ? ' titlebar-title-visible' : ''}`}
            >
              Mousse
            </span>
          </div>
          <div className="titlebar-start-actions">
            <IconButton
              icon={PanelLeft}
              label={sidebarLabel}
              title={sidebarTitle}
              variant="titlebar"
              className={`titlebar-sidebar-toggle${showBadge ? ' titlebar-sidebar-toggle--badged' : ''}`}
              aria-expanded={threadsSidebarOpen}
              onClick={() => setThreadsSidebarOpen(!threadsSidebarOpen)}
            >
              {/* Inside the button, so the count lands on the toggle wherever the title bar puts it. */}
              {showBadge && (
                <span className="titlebar-attention-badge" aria-hidden="true">
                  {needsMeCount > 99 ? '99+' : needsMeCount}
                </span>
              )}
            </IconButton>
            {/* Projects hold threads, so the Chats tab has no use for it. */}
            {!chatsMode && (
              <IconButton
                icon={FolderPlus}
                label="Add project"
                title={addProjectTitle}
                variant="titlebar"
                onClick={() => useAppStore.getState().setNewProjectOpen(true)}
              />
            )}
            <IconButton
              icon={Edit}
              label={chatsMode ? 'New chat' : 'New thread'}
              title={chatsMode ? 'New chat' : newThreadTitle}
              variant="titlebar"
              onClick={() => {
                if (chatsMode) useChatsStore.setState({ newChatOpen: true, newChatKind: 'direct' })
                else if (hasProjects && pickerOn) setProjectPickerOpen(true)
                else void runWithToast('start a thread', createAndSelectThread, { retry: true })
              }}
            />
          </div>
        </div>
        <TitleBarNav />
      </div>
      <div className="titlebar-controls">
        <div className="titlebar-app-actions">
          <IconButton
            icon={Info}
            label="Thread details"
            title={sideCardTitle}
            variant="titlebar"
            className={sideCardVisible ? 'titlebar-side-card-on' : undefined}
            aria-pressed={sideCardVisible}
            disabled={sideCardUnavailable !== null}
            onClick={toggleSideCard}
          />
          {panelAvailable && <IconButton
            icon={mainAreaOpen ? PanelRightClose : PanelRightOpen}
            label={panelLabel}
            title={panelTitle}
            variant="titlebar"
            className={mainAreaOpen ? 'titlebar-panel-open' : undefined}
            onClick={() => setMainAreaOpen(!mainAreaOpen)}
          />}
        </div>
        <WindowCaptionButtons />
      </div>
    </header>
    <NewThreadPicker open={projectPickerOpen} onClose={() => setProjectPickerOpen(false)} />
    </>
  )
}
