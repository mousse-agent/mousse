import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ExpiryIcon, ExpiryMenu } from './ExpiryMenu'
import { expiryDurationLabel, expiryShortLabel } from '../../shared/threadExpiry'
import { Check, ChevronDown, ChevronRight, Folder, FolderPlus, GitBranch, Incognito, Laptop, Plus, RefreshCw, Search, Server } from '../lib/icons'
import type { NodeId } from '../../shared/net'
import type { GitScope, Project } from '../../shared/types'
import { focusInitialMenuItem, useMenuKeyboard } from '../hooks/useMenuKeyboard'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import type { Device } from '../lib/netDevices'
import type { ComposerWorkspace } from '../lib/newThread'
import { terminalLocations } from '../lib/folderLabel'
import { groupProjects, type ProjectGroup } from '../lib/projectGroups'
import { groupUnavailable, newThreadPlace, placeWithoutProject } from '../lib/projectPlace'
import { localProjectsOf } from '../hooks/useLocalProjects'
import { folderKey } from '../lib/activeProject'
import { useGitStatus, type GitStatusView } from '../stores/gitStatusStore'
import { LOCAL_RUN_ON_ID, canMoveTo, canPickComputer, menuRowLabel, runOnLabel, runOnRows, type UnreadComputer } from './sideCard/deviceMenu'
import type { DraftProjectPlaces } from '../lib/addToMachine'
import { Spinner } from './ui/Spinner'
import { RemoteProjectDialog } from './RemoteProjectDialog'
import { sourceControlClient } from '../lib/sourceControl'
import { remoteReason } from '../lib/remoteComputers'
import { ProjectIcon } from './ProjectIcon'
import { shortPath } from './newThreadPickerLogic'
import { shortenPathMiddle } from '../lib/projectTooltip'
import { openDevice } from '../lib/settingsNavigation'
import { branchSearchAria, localBranchNames } from './sideCard/gitSectionLogic'
import '../styles/composer-workspace.css'
import { errorText } from '../lib/errorText'

/** What the settings row needs to offer other computers. Without it, or with no other computer, it reads "This computer". */
export interface ComposerDeviceProps {
  /** This computer's name. */
  localName: string
  /** The user's devices; phones are left out of the menu. */
  devices: readonly Device[]
  /** Computers that stopped sharing their threads with this one: named in the menu, not offered. */
  notSharing?: ReadonlySet<string>
  /** Called when the Run on menu opens, so the list is fresh. */
  onRefresh: () => void
  /** Picks where the chat runs; undefined is this computer. */
  onSelect: (node: NodeId | undefined) => void
  /** Asks the picked computer to open a folder as a project; resolves with its refusal, if any. */
  onOpenRemoteProject: (path: string) => Promise<string | undefined>
  /**
   * With a project picked: where it is. The menu offers computers that have it, the current pick, and computers
   * whose list is still loading or failed. Add to machine (`onAddToMachine`) is available for the other computers.
   */
  places?: DraftProjectPlaces
  /** Reads a computer's project list again (a failed row picked). */
  onRetryProjects?: (node: string) => void
  onAddToMachine?: () => void
  /** The computer the chat left for one that has its project (`ComposerWorkspace.wantedNode`): one click adds it there. */
  addToWanted?: { name: string; project: string; onAdd: () => void }
  /** The computers whose projects the project menu cannot list now. */
  unread?: readonly UnreadComputer[]
}

/** A trigger and its floating menu: focus moves into the menu on open and back on close; a click outside closes it. */
function useAnchoredMenu(disabled: boolean, itemCount: number, onOpen?: () => void) {
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const initialFocusRef = useRef(0)
  const focusedRowRef = useRef<Element | null>(null)
  const menuId = useId()
  const open = menuOpen && !disabled
  const menuStyle = useFloatingPosition({ open, anchorRef: triggerRef, contentRef: menuRef, placement: 'below-start', deps: [itemCount] })
  const close = () => {
    setMenuOpen(false)
    triggerRef.current?.focus()
  }
  const menuKeyDown = useMenuKeyboard(menuRef, close)
  const show = (index: number) => {
    initialFocusRef.current = index
    onOpen?.()
    setMenuOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const focused = (event: FocusEvent) => { focusedRowRef.current = event.target as Element }
    document.addEventListener('focusin', focused)
    if (menuStyle.visibility === 'visible') itemRefs.current[initialFocusRef.current]?.focus()
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('focusin', focused)
      document.removeEventListener('pointerdown', outside)
    }
  }, [open, menuStyle.visibility])

  // The focused row can go while the menu is open (a computer's list was read): the keyboard stays in the menu.
  // Focus that left a row still listed is left alone.
  useEffect(() => {
    if (open && menuStyle.visibility === 'visible' && document.activeElement === document.body && focusedRowRef.current?.isConnected === false) focusInitialMenuItem(menuRef.current)
  })

  /** Arrow keys on the trigger open the menu on the selected item (Down) or the last one (Up). */
  const triggerKeyDown = (selectedIndex: number) => (event: ReactKeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    show(event.key === 'ArrowUp' ? itemCount - 1 : selectedIndex)
  }
  const triggerProps = {
    ref: triggerRef,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined
  }
  return { open, show, close, menuRef, menuId, menuStyle, menuKeyDown, itemRefs, triggerKeyDown, triggerProps }
}

/** About the room beside a name in the project menu, at its 12px text. */
const SAME_NAME_PATH_MAX = 36

/**
 * The folder shown dim beside a project's name in the project menu, for each project whose name another listed project
 * also has (letter case aside): the home folder as `~`, middle folders elided to fit. A unique name gets none.
 */
export function sameNamePaths(projects: readonly Pick<Project, 'id' | 'name' | 'path'>[]): Map<string, string> {
  const nameKey = (name: string) => name.trim().toLocaleLowerCase()
  const counts = new Map<string, number>()
  for (const project of projects) counts.set(nameKey(project.name), (counts.get(nameKey(project.name)) ?? 0) + 1)
  const paths = new Map<string, string>()
  for (const project of projects) {
    if ((counts.get(nameKey(project.name)) ?? 0) > 1) paths.set(project.id, shortenPathMiddle(shortPath(project.path), SAME_NAME_PATH_MAX))
  }
  return paths
}

/** Why each computer that has the project cannot run it: the tooltip of a row that cannot be picked. */
function unavailableReason(group: ProjectGroup, nameOf: (node: string | undefined) => string): string {
  const reasons = group.members.map((member) => `${nameOf(member.node)} ${member.offline ? 'is offline' : 'is not sharing its projects with this computer'}`)
  return [...new Set(reasons)].join('. ')
}

/**
 * Above a new thread's composer: the project it starts in. It lists the projects of every computer, whichever one is
 * picked, a project on several as one row; a row names a computer only when picking it would move the chat there.
 */
export function ComposerProjectPicker({ projects: listed, workspace, disabled, device, placeOf = (group) => newThreadPlace(group, [], workspace), onPick, onOpenProject, onError }: {
  /** The projects of every computer; a private thread is offered this computer's only. */
  projects: Project[]
  workspace: ComposerWorkspace
  disabled: boolean
  device?: ComposerDeviceProps
  /** The checkout a new thread in the project would run in (`newThreadPlace`). */
  placeOf?: (group: ProjectGroup) => Project | undefined
  /** Picks a project; undefined is none. */
  onPick: (group: ProjectGroup | undefined) => void
  onOpenProject: () => Promise<void>
  onError: (message: string) => void
}) {
  const [opening, setOpening] = useState(false)
  const [remoteDialog, setRemoteDialog] = useState(false)
  const projects = useMemo(() => workspace.localOnly ? localProjectsOf(listed) : listed, [listed, workspace.localOnly])
  const project = projects.find((entry) => entry.id === workspace.projectId)
  const { groups, groupOf } = useMemo(() => groupProjects(projects), [projects])
  const selectedGroup = workspace.projectId ? groupOf.get(workspace.projectId) ?? workspace.projectId : ''
  const choices = [
    { id: '', name: 'No project' },
    ...(workspace.projectId && !project ? [{ id: workspace.projectId, name: 'Unavailable project' }] : []),
    ...groups.map((group) => group.project)
  ]
  const projectName = groups.find((group) => group.id === selectedGroup)?.project.name
  const selectedIndex = Math.max(0, choices.findIndex((entry) => entry.id === selectedGroup))
  const unread = (!workspace.localOnly && device?.unread) || []
  const menu = useAnchoredMenu(disabled || opening, choices.length + unread.length + 1, device?.onRefresh)
  const nameOf = (node: string | undefined) => device ? runOnLabel(device.localName, device.devices, node as NodeId | undefined) : ''
  const withoutProject = placeWithoutProject(workspace, (node) => Boolean(device && canMoveTo(device.devices, device.notSharing, node)))
  // Two projects of one name are told apart by their folders.
  const folders = useMemo(() => sameNamePaths(groups.map((group) => group.project)), [groups])

  return (
    <div className="new-thread-row new-thread-row-above">
      <button
        {...menu.triggerProps}
        type="button"
        className={`new-thread-chip new-thread-project${menu.open ? ' open' : ''}`}
        title={project?.path ?? 'Project'}
        aria-label="Project"
        data-project-id={workspace.projectId ?? ''}
        disabled={disabled || opening}
        onClick={() => menu.open ? menu.close() : menu.show(selectedIndex)}
        onKeyDown={menu.triggerKeyDown(selectedIndex)}
      >
        <ProjectIcon project={project} size={14} fallback={<Folder size={14} aria-hidden="true" />} />
        <span>{projectName ?? (workspace.projectId ? 'Unavailable project' : 'No project')}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {menu.open && (
        <FloatingPortal>
          <div
            ref={menu.menuRef}
            id={menu.menuId}
            className={`composer-workspace-menu composer-workspace-project-menu scrollbar-ultra-thin${folders.size > 0 ? ' composer-workspace-project-menu-wide' : ''}`}
            role="menu"
            aria-label="Select project"
            style={menu.menuStyle}
            onKeyDown={menu.menuKeyDown}
          >
            {choices.map((entry, index) => {
              const group = groups.find((candidate) => candidate.id === entry.id)
              const place = group && placeOf(group)
              const unavailable = group && !place ? groupUnavailable(group) : undefined
              // Picking it moves the chat to another computer, which the row names.
              const goesTo = entry.id === '' ? withoutProject : place?.node
              const moves = Boolean(device && (place || entry.id === '') && goesTo !== workspace.node)
              return (
                <button
                  key={entry.id}
                  ref={(element) => { menu.itemRefs.current[index] = element }}
                  type="button"
                  role="menuitemradio"
                  tabIndex={-1}
                  aria-checked={entry.id === selectedGroup}
                  aria-disabled={unavailable ? true : undefined}
                  className="composer-workspace-menu-item"
                  data-project-id={entry.id}
                  title={unavailable && device ? unavailableReason(group!, nameOf) : place?.path ?? group?.project.path}
                  onClick={() => {
                    if (unavailable) return
                    if (entry.id !== selectedGroup || moves) onPick(group)
                    menu.close()
                  }}
                >
                  <ProjectIcon project={group?.project} fallback={<Folder size={16} aria-hidden="true" />} />
                  <span className="composer-workspace-project-name">{entry.name}</span>
                  {folders.has(entry.id) && <span className="composer-workspace-project-folder">{folders.get(entry.id)}</span>}
                  {(unavailable || moves) && (
                    <span className="composer-workspace-menu-note composer-workspace-menu-hint composer-workspace-project-place">{unavailable ?? nameOf(goesTo)}</span>
                  )}
                  {entry.id === selectedGroup && <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" />}
                </button>
              )
            })}
            {unread.map((computer, index) => (
              <button
                key={computer.node}
                ref={(element) => { menu.itemRefs.current[choices.length + index] = element }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={computer.retry ? undefined : true}
                className="composer-workspace-menu-item"
                data-unread-node={computer.node}
                title={computer.retry ? 'Read again' : undefined}
                onClick={computer.retry ? () => device?.onRetryProjects?.(computer.node) : undefined}
              >
                {computer.loading ? <Spinner size={14} /> : <Server size={16} aria-hidden="true" />}
                <span>{computer.text}</span>
                {computer.retry && <RefreshCw size={14} className="composer-workspace-menu-note" aria-hidden="true" />}
              </button>
            ))}
            <div className="composer-workspace-menu-separator" role="separator" />
            <button
              ref={(element) => { menu.itemRefs.current[choices.length + unread.length] = element }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="composer-workspace-menu-item"
              data-project-id="__open_project__"
              onClick={() => {
                menu.close()
                if (workspace.node && device) {
                  setRemoteDialog(true)
                  return
                }
                setOpening(true)
                void onOpenProject().catch((error) => onError(errorText(error)))
                  .finally(() => setOpening(false))
              }}
            >
              <FolderPlus size={16} aria-hidden="true" />
              <span>Add project</span>
            </button>
          </div>
        </FloatingPortal>
      )}
      {remoteDialog && device && workspace.node && (
        <AddRemoteProjectDialog node={workspace.node} device={device} projects={projects} onClose={() => setRemoteDialog(false)} />
      )}
    </div>
  )
}

/** Add project for a new chat on another computer: a folder of that computer, browsed there or typed. */
export function AddRemoteProjectDialog({ node, device, projects, onClose }: {
  node: NodeId
  device: ComposerDeviceProps
  /** The projects of every computer: the folders of that computer's are offered as recent. */
  projects: readonly Project[]
  onClose: () => void
}) {
  const name = runOnLabel(device.localName, device.devices, node)
  return (
    <RemoteProjectDialog
      deviceName={name}
      recents={projects.filter((entry) => entry.node === node).map((entry) => entry.path)}
      browse={(path) => sourceControlClient.browse(node, path).catch((error: unknown) => {
        // In that computer's own words when it gave a reason (an older Mousse there cannot browse).
        throw new Error(remoteReason(error, name))
      })}
      onSubmit={device.onOpenRemoteProject}
      onClose={onClose}
    />
  )
}

/**
 * Below a new thread's composer: where it runs (computer, then checkout or worktree) on the left;
 * Private and when it archives itself on the right.
 */
export function ComposerThreadSettings({ workspace, disabled, device, checkouts, onChange, onPrivateChange, privateBlocked, onExpiryChange, readsGit = true }: {
  workspace: ComposerWorkspace
  disabled: boolean
  checkouts?: readonly Project[]
  /** Off before the window's profile is known (the warm start): the project's Git state is not read, and no branch shows. */
  readsGit?: boolean
  device?: ComposerDeviceProps
  onChange: (workspace: ComposerWorkspace) => void
  /** Turns Private on or off for the new chat (`Thread.localOnly`). Without it the toggle is not shown. */
  onPrivateChange?: (localOnly: boolean) => void
  /** Why the chat cannot be made private: its project is not on this computer, the only one a private thread runs on. */
  privateBlocked?: string
  /** Picks when the new chat archives itself (`ms` after it is created, or null for never). Without it the menu is not shown. */
  onExpiryChange?: (ms: number | null, stopsRun: boolean) => void
}) {
  const git = useProjectGit(readsGit ? workspace.projectId : undefined)
  const repo = readsGit ? projectRepoState(workspace.projectId, git) : 'unknown'
  // A folder without Git works in place: no worktree and no base branch go out with the new thread.
  useEffect(() => {
    if (repo === 'no' && (workspace.worktreeEnabled || workspace.baseBranch)) onChange(workspaceWithMode(workspace, false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, workspace.worktreeEnabled, workspace.baseBranch])
  return (
    <div className="new-thread-row new-thread-row-below" role="group" aria-label="New thread settings">
      <div className="new-thread-row-group new-thread-row-start">
        {/* The computer is always named; it is a menu only when there is another one to pick. */}
        {device && !workspace.localOnly && (canPickComputer(device.devices, workspace.node) || device.onAddToMachine)
          ? <ComposerDeviceButton device={device} node={workspace.node} disabled={disabled} />
          : (
            <div className="new-thread-chip new-thread-chip-static" role="note" aria-label="Runs on this computer" title={workspace.localOnly ? 'Private threads run on this computer only' : undefined}>
              <Laptop size={14} aria-hidden="true" />
              <span>This computer</span>
            </div>
          )}
        {device?.addToWanted && !workspace.localOnly && (
          <button
            type="button"
            className="new-thread-chip new-thread-add-to"
            title={`${device.addToWanted.project} is not on ${device.addToWanted.name}. Add it to run there.`}
            disabled={disabled}
            onClick={device.addToWanted.onAdd}
          >
            <Plus size={14} aria-hidden="true" />
            <span>Add to {device.addToWanted.name}</span>
          </button>
        )}
        {checkouts && checkouts.length > 1 && (
          <ComposerCheckoutPicker checkouts={checkouts} workspace={workspace} disabled={disabled} readsGit={readsGit} onChange={onChange} />
        )}
        {/* Branches and worktrees are of a Git project: shown once its folder is known to be a repository. */}
        {repo === 'yes' && <ComposerWorkspaceMenu workspace={workspace} git={git} disabled={disabled} onChange={onChange} />}
      </div>
      <div className="new-thread-row-group new-thread-row-end">
        {onPrivateChange && (
          <button
            type="button"
            className={`new-thread-chip new-thread-icon new-thread-private${workspace.localOnly ? ' active' : ''}`}
            title={workspace.localOnly ? 'Private: stays on this computer' : privateBlocked ?? 'Make private: keep this thread on this computer, away from your other devices'}
            aria-label="Make private"
            aria-pressed={Boolean(workspace.localOnly)}
            disabled={disabled || Boolean(privateBlocked && !workspace.localOnly)}
            onClick={() => onPrivateChange(!workspace.localOnly)}
          >
            <Incognito size={15} aria-hidden="true" />
          </button>
        )}
        {onExpiryChange && (
          <ExpiryMenu
            triggerClassName={`new-thread-chip new-thread-icon new-thread-expiry${workspace.expiryMs !== undefined ? ' active' : ''}`}
            triggerTitle={workspace.expiryMs !== undefined ? `Archives itself ${expiryDurationLabel(workspace.expiryMs)} after it starts` : 'Archive this thread after a while'}
            trigger={<><ExpiryIcon />{workspace.expiryMs !== undefined && <span className="new-thread-expiry-label">{expiryShortLabel(workspace.expiryMs)}</span>}</>}
            selectedMs={workspace.expiryMs}
            hasExpiry={false}
            stopsRun={workspace.expiryStopsRun === true}
            disabled={disabled}
            onPick={onExpiryChange}
          />
        )}
      </div>
    </div>
  )
}

function ComposerCheckoutPicker({ checkouts, workspace, disabled, readsGit, onChange }: {
  checkouts: readonly Project[]
  workspace: ComposerWorkspace
  disabled: boolean
  readsGit: boolean
  onChange: (workspace: ComposerWorkspace) => void
}) {
  const selected = Math.max(0, checkouts.findIndex((checkout) => checkout.id === workspace.projectId))
  const menu = useAnchoredMenu(disabled, checkouts.length)
  const folders = terminalLocations(checkouts.map(({ id, path }) => ({ id, cwd: path })))
  const current = folders[checkouts[selected].id]

  return (
    <>
      <button {...menu.triggerProps} type="button"
        className={`new-thread-chip${menu.open ? ' open' : ''}`}
        aria-label={`Checkout: ${current.title}`} title={current.title} disabled={disabled}
        onClick={() => menu.open ? menu.close() : menu.show(selected)} onKeyDown={menu.triggerKeyDown(selected)}
      >
        <Folder size={14} aria-hidden="true" />
        <span>{current.label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {menu.open && (
        <FloatingPortal>
          <div ref={menu.menuRef} id={menu.menuId} role="menu" aria-label="Checkouts"
            className="composer-workspace-menu composer-workspace-project-menu-wide scrollbar-ultra-thin"
            style={menu.menuStyle} onKeyDown={menu.menuKeyDown}
          >
            {checkouts.map((checkout, index) => (
              <button key={checkout.id} ref={(element) => { menu.itemRefs.current[index] = element }}
                type="button" role="menuitemradio" tabIndex={-1} aria-checked={index === selected}
                className="composer-workspace-menu-item" title={checkout.path}
                onClick={() => {
                  if (index !== selected) {
                    const { baseBranch: _previousBranch, ...draft } = workspace
                    onChange({ ...draft, projectId: checkout.id })
                  }
                  menu.close()
                }}
              >
                <Folder size={16} aria-hidden="true" />
                <span className="composer-workspace-checkout-row">
                  <span>{folders[checkout.id].label}</span>
                  <CheckoutDetails checkout={checkout} readsGit={readsGit} />
                </span>
                {index === selected && <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" />}
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}

function CheckoutDetails({ checkout, readsGit }: { checkout: Project; readsGit: boolean }) {
  const unavailable = checkout.offline || checkout.notShared
  const branch = useProjectGit(readsGit && !unavailable ? checkout.id : undefined).branches?.current
  const detail = checkout.offline ? 'Offline' : checkout.notShared ? 'Not shared' : branch
  return <span className="composer-workspace-menu-hint">{shortenPathMiddle(shortPath(checkout.path), 38)}{detail ? ` · ${detail}` : ''}</span>
}

/** The project folder's Git state from the shared store (the side card reads the same entry); nothing without a project. */
function useProjectGit(projectId: string | undefined): GitStatusView {
  const scope: GitScope = { projectId: projectId ?? null, workspaceThreadId: null }
  return useGitStatus(projectId ? folderKey(scope) : null, scope)
}

/** Whether the project's folder is a Git repository: unknown until its first read finishes, or when that read failed. */
export function projectRepoState(projectId: string | undefined, git: Pick<GitStatusView, 'loaded' | 'status' | 'error'>): 'yes' | 'no' | 'unknown' {
  if (!projectId) return 'no'
  if (!git.loaded || git.error || !git.status) return 'unknown'
  return git.status.isRepo ? 'yes' : 'no'
}

/**
 * The text on the workspace button: the branch it works on. The checkout's own branch (`main`), or for a new worktree
 * the branch it starts from (`main (new)`). A detached checkout reads `HEAD`, as Git calls it.
 */
export function workspaceChoiceLabel(worktree: boolean, current: string | null, baseBranch?: string): string {
  const base = baseBranch ?? current ?? 'HEAD'
  return worktree ? `${base} (new)` : current ?? 'HEAD'
}

/**
 * The draft after picking a branch. The checkout's own branch keeps the mode; another one can only be the start of a
 * new worktree (the project folder never switches branch for a thread), so it turns the worktree on.
 */
export function workspaceWithBranch(workspace: ComposerWorkspace, branch: string, current: string | null): ComposerWorkspace {
  const { baseBranch: _previous, ...rest } = workspace
  return branch === current ? rest : { ...rest, worktreeEnabled: true, baseBranch: branch }
}

/** The draft after picking a mode: the current checkout is always on its own branch. */
export function workspaceWithMode(workspace: ComposerWorkspace, worktree: boolean): ComposerWorkspace {
  const { baseBranch, ...rest } = workspace
  return worktree ? { ...rest, worktreeEnabled: true, worktreePicked: true, ...(baseBranch ? { baseBranch } : {}) } : { ...rest, worktreeEnabled: false, worktreePicked: true }
}

/**
 * Where the new thread works in its project: a branch list (with a filter) to start from, then the mode: a new worktree
 * on a new branch, or the project folder as it is. Picking a branch keeps the menu open; picking a mode closes it.
 */
function ComposerWorkspaceMenu({ workspace, git, disabled, onChange }: {
  workspace: ComposerWorkspace
  git: GitStatusView
  disabled: boolean
  onChange: (workspace: ComposerWorkspace) => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const info = git.branches
  const current = info?.current ?? null
  const worktree = Boolean(workspace.projectId && workspace.worktreeEnabled)
  const base = workspace.baseBranch ?? current
  const selected = worktree ? base : current
  const needle = query.trim().toLowerCase()
  const branches = localBranchNames(info).filter((name) => !needle || name.toLowerCase().includes(needle))
  // Read again on open, the folder may have changed branch since; the filter starts empty.
  const menu = useAnchoredMenu(disabled, branches.length + 2, () => {
    void git.refresh()
    setQuery('')
  })
  // Until the branches are read, a muted placeholder holds the place of the name.
  const label = info ? workspaceChoiceLabel(worktree, current, workspace.baseBranch) : null

  useEffect(() => {
    if (!menu.open || menu.menuStyle.visibility !== 'visible') return
    if (info) searchRef.current?.focus()
    else menu.itemRefs.current[0]?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu.open, menu.menuStyle.visibility, Boolean(info)])
  useEffect(() => {
    setActive(Math.max(0, branches.findIndex((name) => name === selected)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu.open, needle, info])

  const pickBranch = (name: string) => onChange(workspaceWithBranch(workspace, name, current))
  const modes = [
    { worktree: true, label: 'New worktree', title: base ? `A new worktree on a new branch from ${base}` : 'A new worktree on a new branch' },
    { worktree: false, label: 'Current checkout', title: current ? `Work in the project folder on ${current}` : 'Work in the project folder' }
  ]

  return (
    <>
      <button
        {...menu.triggerProps}
        aria-haspopup="dialog"
        type="button"
        className={`new-thread-chip new-thread-workspace${menu.open ? ' open' : ''}`}
        title={worktree ? modes[0].title : modes[1].title}
        aria-label={`Where to work: ${label ?? 'reading branch'}`}
        data-worktree={worktree ? 'true' : 'false'}
        disabled={disabled}
        onClick={() => menu.open ? menu.close() : menu.show(-1)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          menu.show(-1)
        }}
      >
        <GitBranch size={14} aria-hidden="true" />
        {label === null ? <span className="new-thread-branch-placeholder" aria-hidden="true" /> : <span>{label}</span>}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {menu.open && (
        <FloatingPortal>
          <div
            ref={menu.menuRef}
            id={menu.menuId}
            className="composer-workspace-menu new-thread-branch-menu"
            role="dialog"
            aria-label="Where to work"
            style={menu.menuStyle}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              menu.close()
            }}
          >
            {info && (
              <>
                <label className="new-thread-branch-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    ref={searchRef}
                    type="text"
                    value={query}
                    placeholder="Find a branch"
                    aria-label="Find a branch"
                    {...branchSearchAria(listId, active, branches.length)}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        event.preventDefault()
                        if (branches.length === 0) return
                        const step = event.key === 'ArrowDown' ? 1 : -1
                        setActive((index) => (index + step + branches.length) % branches.length)
                      } else if (event.key === 'Enter') {
                        event.preventDefault()
                        const name = branches[active]
                        if (name) pickBranch(name)
                      }
                    }}
                  />
                </label>
                <div id={listId} className="new-thread-branch-list scrollbar-ultra-thin" role="listbox" aria-label="Branches">
                  {branches.length === 0
                    ? <p className="new-thread-branch-empty">No matching branches</p>
                    : branches.map((name, index) => (
                      <button
                        key={name}
                        id={`${listId}-${index}`}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={name === selected}
                        data-active={index === active}
                        data-branch={name}
                        className="composer-workspace-menu-item new-thread-branch-option"
                        title={name === current ? `${name}: the project folder's branch` : name}
                        onMouseMove={() => setActive(index)}
                        onClick={() => {
                          pickBranch(name)
                          searchRef.current?.focus()
                        }}
                      >
                        <span>{name}</span>
                        {name === selected && <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" />}
                      </button>
                    ))}
                </div>
                <div className="composer-workspace-menu-separator" role="separator" />
              </>
            )}
            <div role="radiogroup" aria-label="Mode">
              {modes.map((mode, index) => (
                <button
                  key={mode.label}
                  ref={(element) => { menu.itemRefs.current[index] = element }}
                  type="button"
                  role="radio"
                  aria-checked={mode.worktree === worktree}
                  className="composer-workspace-menu-item"
                  data-worktree={mode.worktree ? 'true' : 'false'}
                  title={mode.title}
                  onClick={() => {
                    onChange(workspaceWithMode(workspace, mode.worktree))
                    menu.close()
                  }}
                >
                  <span>{mode.label}</span>
                  {mode.worktree === worktree && <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" />}
                </button>
              ))}
            </div>
          </div>
        </FloatingPortal>
      )}
    </>
  )
}

/** The computer item: names where the chat runs, and opens the Run on menu. */
function ComposerDeviceButton({ device, node, disabled }: { device: ComposerDeviceProps; node: NodeId | undefined; disabled: boolean }) {
  // With a project: only the computers that may have it; the others are one Add to machine away.
  const run = runOnRows({ localName: device.localName, devices: device.devices, workspace: { node }, notSharing: device.notSharing, places: device.places })
  const adds = device.onAddToMachine ? 1 : 0
  const label = runOnLabel(device.localName, device.devices, node)
  const selectedIndex = Math.max(0, run.findIndex((option) => option.active))
  const menu = useAnchoredMenu(disabled, run.length + adds, device.onRefresh)

  const Icon = node ? Server : Laptop
  return (
    <>
      <button
        {...menu.triggerProps}
        type="button"
        className={`new-thread-chip new-thread-device${menu.open ? ' open' : ''}`}
        title={`Run on ${label}`}
        aria-label="Run on"
        data-node={node ?? ''}
        disabled={disabled}
        onClick={() => menu.open ? menu.close() : menu.show(selectedIndex)}
        onKeyDown={menu.triggerKeyDown(selectedIndex)}
      >
        <Icon size={14} aria-hidden="true" />
        <span>{label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {menu.open && (
        <FloatingPortal>
          <div
            ref={menu.menuRef}
            id={menu.menuId}
            className="composer-workspace-menu composer-workspace-device-menu scrollbar-ultra-thin"
            role="menu"
            aria-label="Run on"
            style={menu.menuStyle}
            onKeyDown={menu.menuKeyDown}
          >
            <div className="composer-workspace-menu-label" aria-hidden="true">Run on</div>
            {run.map((option, index) => {
              const RowIcon = option.id === LOCAL_RUN_ON_ID ? Laptop : Server
              const elsewhere = option.fix && !option.active
              return (
                <button
                  key={option.id}
                  ref={(element) => { menu.itemRefs.current[index] = element }}
                  type="button"
                  role={elsewhere ? 'menuitem' : 'menuitemradio'}
                  tabIndex={-1}
                  aria-checked={elsewhere ? undefined : option.active}
                  className={`composer-workspace-menu-item${option.fix ? ' fix' : ''}`}
                  data-node={option.id === LOCAL_RUN_ON_ID ? '' : option.id}
                  disabled={option.disabled && !option.note}
                  aria-disabled={(option.note && !option.fix) ? true : undefined}
                  title={option.reason}
                  aria-label={option.projects || option.fix ? menuRowLabel(option.name, option.reason) : undefined}
                  onClick={option.note && !option.fix ? undefined : () => {
                    if (option.fix) {
                      menu.close()
                      return openDevice(option.id)
                    }
                    // A computer whose list could not be read: the list is read again, and the menu stays open on it.
                    if (option.projects === 'failed') return device.onRetryProjects?.(option.id)
                    device.onSelect(option.id === LOCAL_RUN_ON_ID ? undefined : option.id as NodeId)
                    menu.close()
                  }}
                >
                  {option.projects === 'loading' ? <Spinner size={14} /> : <RowIcon size={16} aria-hidden="true" />}
                  <span>{option.name}</span>
                  {option.projects === 'failed' && <RefreshCw size={14} className="composer-workspace-menu-note" aria-hidden="true" />}
                  {option.note && <span className="composer-workspace-menu-note composer-workspace-menu-hint">{option.note}</span>}
                  {elsewhere && <ChevronRight size={14} aria-hidden="true" />}
                  {option.active && (!option.note || option.fix) && <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" />}
                </button>
              )
            })}
            {device.onAddToMachine && (
              <>
                <div className="composer-workspace-menu-separator" role="separator" />
                <button
                  ref={(element) => { menu.itemRefs.current[run.length] = element }}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="composer-workspace-menu-item"
                  title="Clone this project on another computer, or use its checkout there"
                  onClick={() => {
                    menu.close()
                    device.onAddToMachine?.()
                  }}
                >
                  <Plus size={16} aria-hidden="true" />
                  <span>Add to machine</span>
                </button>
              </>
            )}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
