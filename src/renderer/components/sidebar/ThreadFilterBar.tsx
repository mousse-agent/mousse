import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { Project } from '../../../shared/types'
import type { BotLook } from '../../../shared/bots/personal/look'
import { Archive, ArrowLeftRight, Bot, Check, ChevronRight, EyeOff, Folder, Laptop, Layers, Server, X } from '../../lib/icons'
import { FloatingPortal, useFloatingPosition } from '../../lib/floatingLayer'
import { focusInitialMenuItem, menuItems, nextMenuIndex, useMenuKeyboard } from '../../hooks/useMenuKeyboard'
import { filterSuggestions, keepPickedIds, orderOptions, pickProjects, SHOW_LABELS, type FilterOption, type FilterSuggestion, type ThreadShow } from '../../lib/threadFilter'
import { useThreadFilterStore } from '../../stores/threadFilterStore'
import { useBotsStore } from '../../stores/botsStore'
import { ProjectIcon } from '../ProjectIcon'
import { BotFace } from '../bots/face/BotFace'
import '../../styles/thread-filter.css'

export interface ProjectOption extends FilterOption {
  /** Absent for the No project group. */
  project?: Project
  /** The project's hue (`projectHueColor`), for its folder when it has no icon of its own. */
  color?: string
}

export interface BotOption extends FilterOption {
  look: BotLook
}

export interface ComputerOption extends FilterOption {
  /** True for this computer; false/absent for another of the user's computers. */
  local?: boolean
}

/** Three lines, shorter each: the filter button's glyph (the Bots list's filter uses it too). */
export function FilterLines({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M4 7h16M7 12h10M10 17h4" />
    </svg>
  )
}

export function ProjectMark({ option, size = 14 }: { option: ProjectOption; size?: number }) {
  return (
    <span className="thread-filter-mark" style={option.color ? { color: option.color } : undefined}>
      {option.project
        ? <ProjectIcon project={option.project} size={size} fallback={<Folder size={size} strokeWidth={1.8} aria-hidden="true" />} />
        : <Layers size={size} strokeWidth={1.8} aria-hidden="true" />}
    </span>
  )
}

/** A bot's real face, drawn once and still (a saved picture of it when there is one). */
export function BotMark({ option }: { option: BotOption }) {
  return <span className="thread-filter-mark thread-filter-face"><BotFace look={option.look} state="idle" size={16} view="head" still /></span>
}

export function ComputerMark({ option, size = 14 }: { option: ComputerOption; size?: number }) {
  const Icon = option.local ? Laptop : Server
  return <span className="thread-filter-mark"><Icon size={size} strokeWidth={1.8} aria-hidden="true" /></span>
}

const SHOWS: readonly ThreadShow[] = ['mine', 'bots', 'all']
const EMPTY_COMPUTERS: readonly ComputerOption[] = []

/**
 * The Threads sidebar's filter row, under its tabs: a "Search threads…" field and a filter button, with the active
 * filters as chips below them (`lib/threadFilter.ts`, `threadFilterStore`).
 *
 * - Typing narrows the list by title, project, bot and computer, and suggests matching projects, bots and computers
 *   above it; picking one (click, or Enter on the highlighted one) makes it a filter.
 * - The button opens a short menu: Show, "Project ›", "Bot ›" and (when other computers exist) "Computer ›" (each a
 *   small searchable list beside it), "Group by status" (list view only: `byStatus`, `onByStatusChange`) and Archived. In the Projects tab the menu ticks the projects instead (up to
 *   five in place, more in a "Projects ›" list of checkboxes); unticking one leaves it out of the tree. Project, Bot and
 *   Computer each take several. In both tabs "All projects" ticks every project, or unticks them all when all are
 *   ticked. The two tabs' projects are separate: the Threads tab's (`projectIds`, this session's) never hide the
 *   Projects tree, and the Projects tab's unticked ones (saved) never narrow the Threads list.
 *
 * The swap button after it switches the Threads tab between the Projects tree and the list of cards (`onSwapView`).
 */
export function ThreadFilterBar({ view, projectIds, projectGroupOf, projects, bots, computers = EMPTY_COMPUTERS, onSwapView, byStatus = false, onByStatusChange }: {
  view: 'projects' | 'threads'
  /** The Threads tab's projects (`null`: all); null in the Projects tab, which has its own unticked projects. */
  projectIds: readonly string[] | null
  /** The group of each project, by its own id: `projectIds` are groups, the store keeps the ids they were picked by. */
  projectGroupOf?: ReadonlyMap<string, string>
  projects: readonly ProjectOption[]
  bots: readonly BotOption[]
  computers?: readonly ComputerOption[]
  onSwapView?: () => void
  byStatus?: boolean
  onByStatusChange?: (on: boolean) => void
}) {
  const filter = useThreadFilterStore()
  const fieldId = useId()
  const [menuOpen, setMenuOpen] = useState(false)
  const [active, setActive] = useState(0)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listOptions = view === 'threads' && onByStatusChange !== undefined
  const fieldRef = useRef<HTMLInputElement>(null)

  // The bots are read once something here needs them.
  const needBots = menuOpen || filter.query.trim() !== '' || filter.botIds.length > 0
  useEffect(() => {
    if (needBots && !useBotsStore.getState().loaded) void useBotsStore.getState().refresh()
  }, [needBots])

  // Only the Threads tab filters by project, so only it suggests projects.
  const projectFilter = view === 'threads'
  const allProjectIds = useMemo(() => projects.map((option) => option.id), [projects])
  const suggestions = useMemo(
    () => filterSuggestions(filter.query, { ...filter, projectIds }, projectFilter ? projects : [], bots, computers),
    [filter, projectIds, projectFilter, projects, bots, computers]
  )
  useEffect(() => setActive(0), [filter.query])

  // Picks are worked out by group (what the menu shows), then stored by the ids each group was picked by.
  const setProjects = (picked: readonly string[] | null) =>
    filter.setProjects(keepPickedIds(picked, filter.projectIds, (id) => projectGroupOf?.get(id) ?? id))

  const pick = (suggestion: FilterSuggestion) => {
    if (suggestion.kind === 'project') setProjects(pickProjects(projectIds, suggestion.id, allProjectIds, true))
    else if (suggestion.kind === 'bot') filter.addBot(suggestion.id)
    else filter.addComputer(suggestion.id)
    filter.setQuery('')
    fieldRef.current?.focus()
  }

  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!suggestions.length) return
      event.preventDefault()
      setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length)
    } else if (event.key === 'Enter' && suggestions[active]) {
      event.preventDefault()
      pick(suggestions[active])
    } else if (event.key === 'Escape' && filter.query) {
      event.preventDefault()
      event.stopPropagation()
      filter.setQuery('')
    }
  }

  const hiddenCount = view === 'projects' ? filter.hiddenProjects.filter((id) => projects.some((option) => option.id === id)).length : 0
  const chips: { key: string; icon: ReactNode; label: string; title: string; clear(): void }[] = [
    ...filter.botIds.map((id) => {
      const option = bots.find((entry) => entry.id === id)
      return {
        key: `bot:${id}`,
        icon: option ? <BotMark option={option} /> : <Bot size={13} aria-hidden="true" />,
        label: option?.name ?? 'Bot',
        title: 'Bot',
        clear: () => filter.removeBot(id)
      }
    }),
    ...(projectFilter && projectIds !== null ? [projectChip(projectIds, projects, filter)] : []),
    ...filter.computerIds.map((id) => {
      const option = computers.find((entry) => entry.id === id)
      return {
        key: `computer:${id}`,
        icon: option ? <ComputerMark option={option} size={13} /> : <Server size={13} aria-hidden="true" />,
        label: option?.name ?? 'Computer',
        title: 'Computer',
        clear: () => filter.removeComputer(id)
      }
    }),
    ...(filter.show !== 'mine' && filter.botIds.length === 0 ? [{
      key: 'show', icon: <Bot size={13} aria-hidden="true" />, label: filter.show === 'all' ? 'All threads' : SHOW_LABELS[filter.show], title: 'Show', clear: () => filter.setShow('mine')
    }] : []),
    ...(filter.archived ? [{ key: 'archived', icon: <Archive size={13} aria-hidden="true" />, label: 'Archived', title: 'Archived', clear: () => filter.setArchived(false) }] : []),
    ...(filter.hidden ? [{ key: 'hidden-threads', icon: <EyeOff size={13} aria-hidden="true" />, label: 'Hidden', title: 'Hidden', clear: () => filter.setHidden(false) }] : []),
    ...(hiddenCount > 0 ? [{
      key: 'hidden', icon: <EyeOff size={13} aria-hidden="true" />, label: `${hiddenCount} hidden`, title: 'Hidden projects', clear: filter.clearHiddenProjects
    }] : [])
  ]
  const menuSet = filter.show !== 'mine' || filter.archived || filter.hidden || (projectFilter && projectIds !== null) || filter.botIds.length > 0 || filter.computerIds.length > 0 || hiddenCount > 0

  return (
    <div className="thread-filter">
      <div className="thread-filter-row">
        <input
          ref={fieldRef}
          id={fieldId}
          className="thread-filter-field"
          type="text"
          placeholder="Search threads…"
          aria-label="Search threads"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={suggestions.length > 0}
          aria-controls={suggestions.length ? `${fieldId}-suggestions` : undefined}
          aria-activedescendant={suggestions.length ? `${fieldId}-suggestion-${active}` : undefined}
          spellCheck={false}
          autoComplete="off"
          value={filter.query}
          onChange={(event) => filter.setQuery(event.target.value)}
          onKeyDown={onFieldKeyDown}
        />
        <button
          ref={buttonRef}
          type="button"
          className={`thread-filter-button${menuSet ? ' set' : ''}`}
          aria-label="Filter threads"
          title="Filter"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <FilterLines />
        </button>
        {onSwapView && (
          <button
            type="button"
            className="thread-filter-button thread-filter-swap"
            aria-label={view === 'projects' ? 'Show as a list' : 'Show by project'}
            title={view === 'projects' ? 'Show as a list' : 'Show by project'}
            onClick={onSwapView}
          >
            <ArrowLeftRight size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>

      {suggestions.length > 0 && (
        <div className="thread-filter-suggestions" id={`${fieldId}-suggestions`} role="listbox" aria-label="Filter by">
          {suggestions.map((suggestion, index) => {
            const project = suggestion.kind === 'project' ? projects.find((option) => option.id === suggestion.id) : undefined
            const bot = suggestion.kind === 'bot' ? bots.find((option) => option.id === suggestion.id) : undefined
            const computer = suggestion.kind === 'computer' ? computers.find((option) => option.id === suggestion.id) : undefined
            return (
              <div
                key={`${suggestion.kind}:${suggestion.id}`}
                id={`${fieldId}-suggestion-${index}`}
                className={`thread-filter-suggestion${index === active ? ' active' : ''}`}
                role="option"
                aria-selected={index === active}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(suggestion)}
              >
                {project ? <ProjectMark option={project} /> : bot ? <BotMark option={bot} /> : computer ? <ComputerMark option={computer} /> : null}
                <span className="thread-filter-suggestion-kind">{suggestion.kind === 'project' ? 'Project:' : suggestion.kind === 'bot' ? 'Bot:' : 'Computer:'}</span>
                <span className="thread-filter-suggestion-name">{suggestion.name}</span>
                {index === active && <span className="thread-filter-suggestion-enter" aria-hidden="true">↵</span>}
              </div>
            )
          })}
        </div>
      )}

      {chips.length > 0 && (
        <div className="thread-filter-chips" role="list" aria-label="Filters">
          {chips.map((chip) => (
            <span key={chip.key} className="thread-filter-chip" role="listitem" title={chip.title}>
              {chip.icon}
              <span className="thread-filter-chip-label">{chip.label}</span>
              <button type="button" className="thread-filter-chip-clear" aria-label={`Clear ${chip.title.toLowerCase()} filter: ${chip.label}`} onClick={() => { chip.clear(); fieldRef.current?.focus() }}>
                <X size={11} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      {menuOpen && (
        <FilterMenu
          view={view}
          anchorRef={buttonRef}
          projects={projects}
          bots={bots}
          computers={computers}
          projectIds={projectIds}
          setProjects={setProjects}
          byStatus={listOptions ? byStatus : undefined}
          onByStatusChange={onByStatusChange}
          onClose={(refocus) => {
            setMenuOpen(false)
            if (refocus) buttonRef.current?.focus()
          }}
        />
      )}
    </div>
  )
}

/**
 * The Threads tab's one chip for its projects: the project when one is kept, "N projects" for several, "No projects"
 * when "All projects" unticked them all. Clearing it goes back to all projects.
 */
function projectChip(projectIds: readonly string[], projects: readonly ProjectOption[], filter: { setProjects(ids: null): void }) {
  const option = projectIds.length === 1 ? projects.find((entry) => entry.id === projectIds[0]) : undefined
  return {
    key: 'project', icon: option ? <ProjectMark option={option} size={13} /> : <Folder size={13} aria-hidden="true" />,
    label: option?.name ?? (projectIds.length === 0 ? 'No projects' : projectIds.length === 1 ? 'Project' : `${projectIds.length} projects`),
    title: projectIds.length > 1 ? 'Projects' : 'Project', clear: () => filter.setProjects(null)
  }
}

type SubKind = 'project' | 'shown' | 'bot' | 'computer'

/** The Projects tab's menu ticks this many projects in place; with more, they move into "Projects ›". */
const INLINE_PROJECTS = 5

function FilterMenu({ view, anchorRef, projects, bots, computers, projectIds, setProjects, byStatus, onByStatusChange, onClose }: {
  byStatus?: boolean
  onByStatusChange?: (on: boolean) => void
  view: 'projects' | 'threads'
  anchorRef: React.RefObject<HTMLButtonElement | null>
  projects: readonly ProjectOption[]
  bots: readonly BotOption[]
  computers: readonly ComputerOption[]
  projectIds: readonly string[] | null
  setProjects(picked: readonly string[] | null): void
  onClose(refocus: boolean): void
}) {
  const filter = useThreadFilterStore()
  const menuRef = useRef<HTMLDivElement>(null)
  const [sub, setSub] = useState<SubKind | null>(null)
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: menuRef, placement: 'below-end', gap: 6, deps: [view, projects.length, computers.length > 0] })
  const onMenuKeyDown = useMenuKeyboard(menuRef, () => onClose(true))

  // The menu is placed (and made visible) by useFloatingPosition after it mounts; a hidden item cannot take focus, so wait a frame.
  useEffect(() => {
    const frame = requestAnimationFrame(() => focusInitialMenuItem(menuRef.current))
    return () => cancelAnimationFrame(frame)
  }, [])
  useEffect(() => {
    const away = (event: MouseEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onClose(false)
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [anchorRef, onClose])

  const hidden = new Set(filter.hiddenProjects)
  const hiddenCount = projects.filter((option) => hidden.has(option.id)).length
  const allProjectIds = projects.map((option) => option.id)
  // The Projects tab's "All projects": shows them all, or, when all show already, hides them all so one can be ticked alone.
  const toggleAllShown = () => {
    if (hiddenCount === 0) filter.hideProjects(allProjectIds)
    else filter.clearHiddenProjects()
  }
  // The Threads tab's projects: all of them while the filter keeps every project (null).
  const keptProjectIds = projectIds === null ? allProjectIds : allProjectIds.filter((id) => projectIds.includes(id))
  const closeSub = () => {
    setSub(null)
    menuRef.current?.querySelector<HTMLElement>('[aria-expanded="true"][data-sub]')?.focus()
  }
  const subConfig: Record<SubKind, {
    anyLabel: string
    searchLabel: string
    options: readonly FilterOption[]
    selected: readonly string[]
    multiple?: boolean
    anyChecked?: boolean
    mark(option: FilterOption): ReactNode
    pick(id: string | null): void
  }> = {
    project: {
      anyLabel: 'All projects',
      searchLabel: 'Search projects',
      options: projects,
      selected: keptProjectIds,
      multiple: true,
      // Ticked only while every project is kept: none kept ([]) must not read as all.
      anyChecked: projectIds === null || (projects.length > 0 && keptProjectIds.length === projects.length),
      mark: (option) => <ProjectMark option={option as ProjectOption} />,
      pick: (id) => setProjects(pickProjects(projectIds, id, allProjectIds))
    },
    shown: {
      anyLabel: 'All projects',
      searchLabel: 'Search projects',
      options: projects,
      selected: projects.filter((option) => !hidden.has(option.id)).map((option) => option.id),
      multiple: true,
      anyChecked: hiddenCount === 0,
      mark: (option) => <ProjectMark option={option as ProjectOption} />,
      pick: (id) => {
        if (id === null) toggleAllShown()
        else filter.setProjectHidden(id, !hidden.has(id))
      }
    },
    bot: {
      anyLabel: 'Any bot',
      searchLabel: 'Search bots',
      options: bots,
      selected: filter.botIds,
      multiple: true,
      mark: (option) => <BotMark option={option as BotOption} />,
      pick: (id) => {
        if (id === null) filter.clearBots()
        else filter.toggleBot(id)
      }
    },
    computer: {
      anyLabel: 'All computers',
      searchLabel: 'Search computers',
      options: computers,
      selected: filter.computerIds,
      multiple: true,
      mark: (option) => <ComputerMark option={option as ComputerOption} />,
      pick: (id) => {
        if (id === null) filter.clearComputers()
        else filter.toggleComputer(id)
      }
    }
  }
  const computerValue = filter.computerIds.length === 0
    ? 'All'
    : filter.computerIds.length === 1
      ? (computers.find((option) => option.id === filter.computerIds[0])?.name ?? 'Computer')
      : `${filter.computerIds.length} selected`
  const projectValue = projectIds === null
    ? 'All'
    : keptProjectIds.length === 0
      ? 'None'
      : keptProjectIds.length === 1
        ? (projects.find((option) => option.id === keptProjectIds[0])?.name ?? 'Project')
        : `${keptProjectIds.length} of ${projects.length}`
  // A chosen bot overrides Show (its threads show whatever Show says), so no Show is ticked meanwhile.
  const showChecked = (show: ThreadShow) => filter.botIds.length === 0 && filter.show === show
  const botValue = filter.botIds.length === 0
    ? 'Any'
    : filter.botIds.length === 1
      ? (bots.find((option) => option.id === filter.botIds[0])?.name ?? 'Bot')
      : `${filter.botIds.length} selected`
  const subTrigger = (kind: SubKind, label: string, value: string) => {
    const config = subConfig[kind]
    return (
      <div className="threads-context-submenu-anchor" role="none">
        <button
          type="button"
          role="menuitem"
          data-sub={kind}
          className="threads-context-menu-item thread-filter-menu-item"
          aria-haspopup="menu"
          aria-expanded={sub === kind}
          onClick={() => setSub(sub === kind ? null : kind)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') {
              event.preventDefault()
              setSub(kind)
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') setSub(null)
          }}
        >
          <span className="thread-filter-check" aria-hidden="true" />
          <span>{label}</span>
          <span className="thread-filter-menu-value">{value}</span>
          <ChevronRight className="threads-context-submenu-chevron" aria-hidden="true" />
        </button>
        {sub === kind && (
          <FilterSubList
            label={label}
            anyLabel={config.anyLabel}
            searchLabel={config.searchLabel}
            options={config.options}
            selected={config.selected}
            multiple={config.multiple}
            anyChecked={config.anyChecked}
            mark={config.mark}
            onPick={(id) => {
              config.pick(id)
              if (!config.multiple) onClose(true)
            }}
            onBack={closeSub}
          />
        )}
      </div>
    )
  }

  return (
    <FloatingPortal>
      <div
        ref={menuRef}
        className="threads-context-menu thread-filter-menu"
        role="menu"
        aria-label="Filter threads"
        style={style}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose(true)
            return
          }
          onMenuKeyDown(event)
        }}
      >
        <div className="thread-filter-menu-label" role="presentation">Show</div>
        {SHOWS.map((show) => (
          <button
            key={show}
            type="button"
            role="menuitemradio"
            aria-checked={showChecked(show)}
            className="threads-context-menu-item thread-filter-menu-item"
            disabled={filter.botIds.length > 0}
            title={filter.botIds.length > 0 ? 'A bot is chosen: its threads show' : undefined}
            onClick={() => filter.setShow(show)}
          >
            <span className="thread-filter-check" aria-hidden="true">{showChecked(show) && <Check size={14} strokeWidth={2.2} />}</span>
            <span>{SHOW_LABELS[show]}</span>
          </button>
        ))}
        <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />
        {view === 'projects' && projects.length > INLINE_PROJECTS ? subTrigger('shown', 'Projects', hiddenCount === 0 ? 'All' : `${projects.length - hiddenCount} of ${projects.length}`) : view === 'projects' ? (
          <>
            <div className="thread-filter-menu-label" role="presentation">Projects</div>
            <div className="thread-filter-menu-projects">
              {projects.length > 0 && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={hiddenCount === 0}
                  className="threads-context-menu-item thread-filter-menu-item"
                  onClick={toggleAllShown}
                >
                  <span className="thread-filter-check" aria-hidden="true">{hiddenCount === 0 && <Check size={14} strokeWidth={2.2} />}</span>
                  <span>All projects</span>
                </button>
              )}
              {projects.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={!hidden.has(option.id)}
                  className="threads-context-menu-item thread-filter-menu-item"
                  onClick={() => filter.setProjectHidden(option.id, !hidden.has(option.id))}
                >
                  <span className="thread-filter-check" aria-hidden="true">{!hidden.has(option.id) && <Check size={14} strokeWidth={2.2} />}</span>
                  <ProjectMark option={option} />
                  <span className="thread-filter-option-name">{option.name}</span>
                </button>
              ))}
            </div>
            {/* Ends the "Projects" group, so Bot and Computer below do not read as part of it. */}
            <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />
          </>
        ) : subTrigger('project', 'Project', projectValue)}
        {subTrigger('bot', 'Bot', botValue)}
        {computers.length > 0 && subTrigger('computer', 'Computer', computerValue)}
        <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />
        {byStatus !== undefined && onByStatusChange && (
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={byStatus}
            className="threads-context-menu-item thread-filter-menu-item"
            title="Working threads fold into a section at the bottom"
            onClick={() => onByStatusChange(!byStatus)}
          >
            <span className="thread-filter-check" aria-hidden="true">{byStatus && <Check size={14} strokeWidth={2.2} />}</span>
            <span>Group by status</span>
          </button>
        )}
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={filter.archived}
          className="threads-context-menu-item thread-filter-menu-item"
          onClick={() => filter.setArchived(!filter.archived)}
        >
          <span className="thread-filter-check" aria-hidden="true">{filter.archived && <Check size={14} strokeWidth={2.2} />}</span>
          <span>Archived</span>
        </button>
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={filter.hidden}
          className="threads-context-menu-item thread-filter-menu-item"
          onClick={() => filter.setHidden(!filter.hidden)}
        >
          <span className="thread-filter-check" aria-hidden="true">{filter.hidden && <Check size={14} strokeWidth={2.2} />}</span>
          <span>Hidden</span>
        </button>
      </div>
    </FloatingPortal>
  )
}

/**
 * "Project ›", "Bot ›" and "Computer ›": a search line, then "Recent" (the few used last) and the rest by name; it
 * scrolls. Arrows move from the search line into the list and back; Escape or the left arrow go back to the menu.
 */
function FilterSubList({ label, anyLabel, searchLabel, options, selected, multiple = false, anyChecked, mark, onPick, onBack }: {
  label: string
  anyLabel: string
  searchLabel: string
  options: readonly FilterOption[]
  selected: readonly string[]
  multiple?: boolean
  /** Whether the first row ("All …") is ticked; by default, when nothing is selected. */
  anyChecked?: boolean
  mark(option: FilterOption): ReactNode
  onPick(id: string | null): void
  onBack(): void
}) {
  const [search, setSearch] = useState('')
  const [flip, setFlip] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const { recent, rest } = useMemo(() => orderOptions(options, search), [options, search])
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const itemRole = multiple ? 'menuitemcheckbox' : 'menuitemradio'
  const anyTicked = anyChecked ?? selectedSet.size === 0

  useLayoutEffect(() => {
    const list = listRef.current
    if (list) setFlip(list.getBoundingClientRect().right > window.innerWidth - 8)
    inputRef.current?.focus()
  }, [])

  const item = (option: FilterOption) => {
    const checked = selectedSet.has(option.id)
    return (
      <button
        key={option.id}
        type="button"
        role={itemRole}
        aria-checked={checked}
        className="threads-context-menu-item thread-filter-menu-item"
        onClick={() => onPick(option.id)}
      >
        <span className="thread-filter-check" aria-hidden="true">{checked && <Check size={14} strokeWidth={2.2} />}</span>
        {mark(option)}
        <span className="thread-filter-option-name">{option.name}</span>
      </button>
    )
  }

  return (
    <div
      ref={listRef}
      className={`threads-context-menu threads-context-submenu thread-filter-sublist${flip ? ' flip' : ''}`}
      role="menu"
      aria-label={label}
      data-submenu=""
      onKeyDown={(event) => {
        event.stopPropagation()
        const fromInput = event.target === inputRef.current
        if (event.key === 'Escape' || (event.key === 'ArrowLeft' && !fromInput)) {
          event.preventDefault()
          onBack()
          return
        }
        const items = menuItems(listRef.current)
        if (fromInput) {
          if (event.key === 'ArrowDown' && items.length) {
            event.preventDefault()
            items[0].focus()
          } else if (event.key === 'Enter' && search.trim() && items[1]) {
            // The first match, past "All projects" / "Any bot".
            event.preventDefault()
            items[1].click()
          }
          return
        }
        const index = items.indexOf(document.activeElement as HTMLElement)
        if (event.key === 'ArrowUp' && index === 0) {
          event.preventDefault()
          inputRef.current?.focus()
          return
        }
        const next = nextMenuIndex(event.key, index, items.length)
        if (next !== undefined) {
          event.preventDefault()
          items[next]?.focus()
        }
      }}
    >
      <input
        ref={inputRef}
        className="thread-filter-sublist-search"
        type="text"
        placeholder={`${searchLabel}…`}
        aria-label={searchLabel}
        spellCheck={false}
        autoComplete="off"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="thread-filter-sublist-items">
        <button
          type="button"
          role={itemRole}
          aria-checked={anyTicked}
          className="threads-context-menu-item thread-filter-menu-item"
          onClick={() => onPick(null)}
        >
          <span className="thread-filter-check" aria-hidden="true">{anyTicked && <Check size={14} strokeWidth={2.2} />}</span>
          <span>{anyLabel}</span>
        </button>
        {recent.length > 0 && <div className="thread-filter-menu-label" role="presentation">Recent</div>}
        {recent.map(item)}
        {recent.length > 0 && rest.length > 0 && <div className="threads-context-menu-separator thread-filter-menu-separator" role="separator" />}
        {rest.map(item)}
        {!recent.length && !rest.length && <div className="thread-filter-sublist-empty">No matches</div>}
      </div>
    </div>
  )
}
