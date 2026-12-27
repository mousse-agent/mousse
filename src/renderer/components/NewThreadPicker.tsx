import { coverMotion } from '../lib/offscreenMotion'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { FolderPlus, Laptop, Monitor, RefreshCw, Search, Star, X } from '../lib/icons'
import { useCommandOverlay } from '../commands/commandRegistry'
import { useDialogExit, type DialogExit } from '../hooks/useDialogExit'
import { useAppStore } from '../stores/appStore'
import { useComputers, UNKNOWN_COMPUTER_NAME } from '../lib/computers'
import { retryComputerProjects, useComputerProjects } from '../lib/computerProjects'
import { groupProjects } from '../lib/projectGroups'
import { projectHueColor, projectHues } from '../lib/projectHues'
import { projectInitials } from '../lib/projectInitials'
import { useThreadProjectColors } from '../lib/threadProjectColorsSetting'
import { lastUsedBy } from '../lib/threadFilter'
import { modalBackdrop } from '../lib/modalBackdrop'
import { runWithToast } from '../lib/actionToast'
import { createAndSelectNoProjectThread, createAndSelectProjectThread } from '../lib/threadActions'
import { botDayLabel } from './bots/messageGroups'
import { ProjectIcon } from './ProjectIcon'
import { unreadComputers } from './sideCard/deviceMenu'
import { Select, type SelectOption } from './ui/Select'
import { Spinner } from './ui/Spinner'
import { gridMove, initialIndex, pickerSections, shortPath, type GridDirection, type PickerCard } from './newThreadPickerLogic'
import './newThreadPicker.css'

/** Cards per row; the stylesheet lays the grid out in as many columns. */
const COLUMNS = 3
const ALL_COMPUTERS = 'all'
const THIS_COMPUTER = 'self'

const ARROWS: Record<string, GridDirection> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }

/**
 * The title bar's New thread: a grid of the projects of every computer, one card each, starred ones first, then by last use. Enter or a
 * click starts a thread in the highlighted project; the project last picked starts highlighted, on the computer it was
 * picked on, so ✎ then Enter is the old one-step new thread. A star is the project's pin, the same one the sidebar shows.
 */
export function NewThreadPicker({ open, onClose }: { open: boolean; onClose: () => void }) {
  useCommandOverlay('palette', open)
  const { mounted, closing, session, onAnimationEnd } = useDialogExit(open)
  // Outside the title bar, whose drag area, user-select and theme rules are not the picker's.
  return mounted
    ? createPortal(<PickerDialog key={session} closing={closing} onAnimationEnd={onAnimationEnd} onClose={onClose} />, document.body)
    : null
}

/** `closing`: fading out after the picker closed; it takes no input and its cards stay as they were. */
function PickerDialog({ closing, onAnimationEnd, onClose }: Pick<DialogExit, 'closing' | 'onAnimationEnd'> & { onClose: () => void }) {
  const projects = useAppStore((state) => state.projects)
  const liveThreads = useAppStore((state) => state.threads)
  // The thread a pick starts makes its project the last used: held still, or the cards would move during the fade.
  const [threads, setThreads] = useState(liveThreads)
  if (!closing && threads !== liveThreads) setThreads(liveThreads)
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''
  const projectColors = useThreadProjectColors()
  const { byNode, devices } = useComputers()
  const lists = useComputerProjects()
  const unread = useMemo(() => unreadComputers(devices, lists), [devices, lists])
  const [query, setQuery] = useState('')
  const [computer, setComputer] = useState(ALL_COMPUTERS)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()

  const lastUsed = useMemo(() => lastUsedBy(threads, (thread) => thread.projectId), [threads])
  const computerName = (node: string) => byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME
  const { groups, groupOf } = useMemo(() => groupProjects(projects), [projects])
  // As it was when the picker opened: starting a thread changes it, and the cards hold still during the fade.
  const [remembered] = useState(() => useAppStore.getState().lastNewThreadProjectId ?? undefined)
  const sections = useMemo(
    () => pickerSections(groups, threads, lastUsed, computerName, query,
      (project) => computer === ALL_COMPUTERS || (computer === THIS_COMPUTER ? !project.node : project.node === computer), remembered),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computerName reads byNode
    [groups, threads, lastUsed, byNode, query, computer, remembered]
  )
  const cards = useMemo(() => [...sections.starred, ...sections.recent], [sections])

  // The highlight follows a project, not a place, so starring one keeps it highlighted as it moves up.
  const [activeId, setActiveId] = useState<string | null>(() => {
    const first = pickerSections(groups, threads, lastUsed, computerName, '')
    const all = [...first.starred, ...first.recent]
    return all[initialIndex(all, groupOf.get(remembered ?? ''))]?.id ?? null
  })
  const found = cards.findIndex((card) => card.id === activeId)
  const active = found >= 0 ? found : 0
  const activeCard = cards[active]

  // The hue of each project's group, as the Threads tab colours its rows; none with project colours off.
  const hueOf = useMemo(() => {
    if (projectColors === 'off') return new Map<string, number>()
    return projectHues(groups.map((group) => ({ id: group.id, createdAt: group.project.createdAt })))
  }, [groups, projectColors])

  // The computer menu shows only when projects are on more than one computer.
  const computerOptions = useMemo((): SelectOption[] => {
    const nodes = [...new Set(projects.flatMap((project) => (project.node ? [project.node] : [])))]
    if (nodes.length === 0) return []
    return [
      { value: ALL_COMPUTERS, label: 'All computers' },
      ...(projects.some((project) => !project.node) ? [{ value: THIS_COMPUTER, label: 'This computer' }] : []),
      ...nodes.map((node) => ({ value: node, label: byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME }))
    ]
  }, [projects, byNode])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (activeCard) document.getElementById(`${listId}-${activeCard.id}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeCard, listId])

  const start = (card: PickerCard) => {
    if (card.unavailable) return
    onClose()
    void runWithToast('start a thread', () => createAndSelectProjectThread(card.project.id), { retry: true })
  }

  const toggleStar = (card: PickerCard) => {
    const pinned = !card.starred
    void runWithToast(pinned ? 'star the project' : 'unstar the project', () => window.mousse.projects.pin(card.main.id, pinned), { retry: true })
  }

  const onKeyDown = (event: ReactKeyboardEvent) => {
    // The computer menu takes its own Escape first, so this one closes the picker and nothing else sees it.
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    // Only from the search field: the computer menu and the buttons keep their own keys.
    if (event.target !== inputRef.current) return
    const direction = ARROWS[event.key]
    // Left and right move the caret while there is text to move it through.
    if (direction && !((direction === 'left' || direction === 'right') && query)) {
      event.preventDefault()
      const next = cards[gridMove([sections.starred.length, sections.recent.length], active, direction, COLUMNS)]
      if (next) setActiveId(next.id)
    } else if (event.key === 'Enter' && activeCard) {
      event.preventDefault()
      start(activeCard)
    } else if (event.key.toLowerCase() === 'd' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && activeCard) {
      event.preventDefault()
      toggleStar(activeCard)
    }
  }

  const renderCard = (card: PickerCard) => {
    const { project, main } = card
    const isActive = card === activeCard
    const hue = hueOf.get(card.id)
    const when = card.unavailable?.note ?? (card.lastUsed ? botDayLabel(card.lastUsed) : '')
    const ComputerIcon = project.node ? Monitor : Laptop
    return (
      <div
        key={card.id}
        className={`new-thread-picker-card${isActive ? ' active' : ''}${card.unavailable ? ' unavailable' : ''}`}
        onMouseMove={() => { if (!isActive) setActiveId(card.id) }}
      >
        <button
          type="button"
          id={`${listId}-${card.id}`}
          className="new-thread-picker-card-main"
          role="option"
          aria-selected={isActive}
          aria-disabled={card.unavailable ? true : undefined}
          title={card.unavailable?.reason}
          tabIndex={-1}
          onClick={() => start(card)}
        >
          <span className="new-thread-picker-mark" style={hue ? { color: projectHueColor(hue) } : undefined} aria-hidden="true">
            <ProjectIcon project={main} size={18} fallback={projectInitials(main.name)} />
          </span>
          <span className="new-thread-picker-text">
            <span className="new-thread-picker-name">{main.name}</span>
            <span className="new-thread-picker-meta">
              <ComputerIcon size={12} strokeWidth={2} aria-hidden="true" />
              <span className="new-thread-picker-computer">{card.computer}</span>
              {when && <span className="new-thread-picker-when">· {when}</span>}
            </span>
            <span className="new-thread-picker-path" title={project.path}>{shortPath(project.path)}</span>
          </span>
        </button>
        <button
          type="button"
          className={`new-thread-picker-star${card.starred ? ' active' : ''}`}
          aria-label={card.starred ? `Unstar ${main.name}` : `Star ${main.name}`}
          aria-pressed={card.starred}
          title={card.starred ? 'Unstar' : 'Star · also pins it in the sidebar'}
          tabIndex={-1}
          onClick={() => toggleStar(card)}
        >
          <Star size={14} strokeWidth={2} fill={card.starred ? 'currentColor' : 'none'} />
        </button>
      </div>
    )
  }

  const section = (label: string, list: PickerCard[]) =>
    list.length > 0 && (
      <div className="new-thread-picker-section" role="group" aria-label={label}>
        <div className="thread-search-group-label" aria-hidden="true">{label}</div>
        <div className="new-thread-picker-grid">{list.map(renderCard)}</div>
      </div>
    )

  const mod = platform === 'darwin' ? '⌘' : 'Ctrl+'

  return (
    <div
      ref={coverMotion}
      className={`ui-modal-overlay thread-search-overlay new-thread-picker-overlay${closing ? ' is-closing' : ''}`}
      inert={closing}
      onAnimationEnd={onAnimationEnd}
      {...modalBackdrop}
      role="presentation"
    >
      <div
        className="ui-modal-surface thread-search-dialog new-thread-picker"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label="New thread"
      >
        <div className="thread-search-input-row">
          <Search size={16} strokeWidth={2} className="thread-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="thread-search-input"
            value={query}
            placeholder="Find a project…"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeCard ? `${listId}-${activeCard.id}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
          {computerOptions.length > 0 && (
            <Select
              value={computer}
              onChange={setComputer}
              options={computerOptions}
              size="small"
              variant="menu"
              ariaLabel="Computer"
              className="new-thread-picker-computers"
            />
          )}
          <button type="button" className="thread-search-close" onClick={onClose} aria-label="Close">
            <X size={16} strokeWidth={2} />
          </button>
        </div>

        <div className="thread-search-results new-thread-picker-results" id={listId} role="listbox" aria-label="Projects">
          {cards.length === 0 && <div className="thread-search-empty">{projects.length === 0 ? 'No projects yet' : 'No matches'}</div>}
          {section('Starred', sections.starred)}
          {section(sections.starred.length > 0 ? 'Recent' : 'Projects', sections.recent)}
        </div>

        {unread.length > 0 && (
          <div className="new-thread-picker-unread" role="group" aria-label="Computers whose projects are not listed">
            {unread.map((entry) => (
              <span key={entry.node} className="new-thread-picker-unread-row">
                {entry.loading ? <Spinner size={12} /> : <Monitor size={12} strokeWidth={2} aria-hidden="true" />}
                {entry.text}
                {entry.retry && (
                  <button type="button" className="new-thread-picker-retry" title="Read again" aria-label={`Read again: ${entry.text}`} onClick={() => void retryComputerProjects(entry.node)}>
                    <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}

        <div className="thread-search-footer new-thread-picker-footer">
          <button
            type="button"
            className="new-thread-picker-action"
            onClick={() => {
              onClose()
              useAppStore.getState().setNewProjectOpen(true)
            }}
          >
            <FolderPlus size={14} strokeWidth={2} aria-hidden="true" />
            Add project
          </button>
          <button
            type="button"
            className="new-thread-picker-action"
            onClick={() => {
              onClose()
              void runWithToast('start a thread', createAndSelectNoProjectThread, { retry: true })
            }}
          >
            <span className="new-thread-picker-no-project" aria-hidden="true" />
            No project
          </button>
          <span className="new-thread-picker-hints">
            <span className="thread-search-hint"><kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd> navigate</span>
            <span className="thread-search-hint"><kbd>↵</kbd> start</span>
            <span className="thread-search-hint"><kbd>{mod}D</kbd> star</span>
            <span className="thread-search-hint"><kbd>esc</kbd> close</span>
          </span>
        </div>
      </div>
    </div>
  )
}
