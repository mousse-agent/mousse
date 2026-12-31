import { useEffect, useRef, useState } from 'react'
import type { NodeId } from '../../../shared/net'
import { FloatingPortal } from '../../lib/floatingLayer'
import { ChevronDown, Folder, FolderPlus, Laptop, RefreshCw, Server } from '../../lib/icons'
import { useRunOnDevices } from '../../hooks/useRunOnDevices'
import { workspaceOnDevice } from '../../lib/remoteComputers'
import { workspaceStaying } from '../../lib/projectPlace'
import { THIS_COMPUTER_NAME, UNKNOWN_COMPUTER_NAME, computerOfTurns, offlineLabel, threadComputerState, useComputer } from '../../lib/computers'
import { retryComputerProjects, useComputerProjects } from '../../lib/computerProjects'
import { draftProjectPlaces } from '../../lib/addToMachine'
import { openDevice } from '../../lib/settingsNavigation'
import { Spinner } from '../ui/Spinner'
import { composerWorkspaceFor, isComposerWorkspaceLocked, isNewEmptyThread } from '../../lib/newThread'
import { useAppStore } from '../../stores/appStore'
import {
  LOCAL_RUN_ON_ID,
  buildDeviceMenu,
  hasDeviceChoices,
  localDeviceName,
  runOnLabel,
  workspaceDraftForChoice,
  type WorkspaceChoice
} from './deviceMenu'
import { OpenInEditor } from './EditorMenuButton'
import { SideCardMenuRow } from './SideCardMenuRow'
import type { SideCardSectionContext } from './SideCardSection'
import { useSideCardMenu } from './useSideCardMenu'
import './deviceSection.css'

const WORKSPACE_ICONS = { checkout: Folder, worktree: FolderPlus } as const

const rowIcon = (Icon: typeof Laptop) => <Icon size={14} aria-hidden="true" />

/**
 * The card's header: one row with the project and the computer the thread runs on, and at its end the editor and
 * file manager the folder opens in on this computer. The computer's name is plain text once the thread has started,
 * while a send is in flight, or when there is nothing to pick; on a new, empty thread it opens a menu to pick where
 * it runs (with the computers it can't run on now and why, as in the composer toolbar) and whether it starts in a new
 * worktree.
 * A thread that has started cannot move to another computer, so it only names the one it runs on. For a thread of
 * another computer the editor button sits under the row, with what it needs from that computer. A subagent's stand-in
 * names the computer the subagent runs on (`computerOfTurns`), as the line above its composer does.
 */
export function DeviceSection({ threadId, projectId }: SideCardSectionContext) {
  const name = useAppStore((s) => localDeviceName(s.appInfo?.deviceName))
  // Only what the header shows: a new copy of the row (a model or level saved) does not draw it again.
  const node = useAppStore((s) => s.threads.find((entry) => entry.id === s.activeThreadId)?.node)
  const offline = useAppStore((s) => s.threads.find((entry) => entry.id === s.activeThreadId)?.offline)
  const notShared = useAppStore((s) => s.threads.find((entry) => entry.id === s.activeThreadId)?.notShared)
  const runsOn = useAppStore((s) => s.threads.find((entry) => entry.id === s.activeThreadId)?.runsOn)
  const isNew = useAppStore((s) => isNewEmptyThread(
    s.activeThreadId,
    s.threads.find((entry) => entry.id === s.activeThreadId),
    s.messages.length
  ))
  const locked = useAppStore(isComposerWorkspaceLocked)
  const project = useAppStore((s) => (projectId ? s.projects.find((entry) => entry.id === projectId)?.name ?? null : null))
  const on = computerOfTurns({ node, runsOn, offline, notShared })
  const computer = useComputer(on.node)
  const remote = Boolean(node) && !isNew
  const elsewhere = Boolean(on.node) && !isNew
  const computerName = elsewhere ? computer?.name ?? on.name ?? UNKNOWN_COMPUTER_NAME : runsOn ? THIS_COMPUTER_NAME : name
  const state = elsewhere ? threadComputerState(on, computer) : 'online'
  const Icon = elsewhere ? Server : Laptop
  return (
    <section className="side-card-section side-card-header" data-thread-id={threadId ?? undefined} aria-label="Computer">
      <div className="side-card-header-row">
        <Icon className="side-card-header-icon" size={14} aria-hidden="true" />
        {isNew
          ? <DeviceMenuButton threadId={threadId} name={name} locked={locked} />
          : <HeaderName project={project} computer={computerName} remote={elsewhere} />}
        {state !== 'online' && <span className="side-card-header-tag">{state === 'offline' ? 'offline' : 'not sharing'}</span>}
        {!remote && <OpenInEditor compact />}
      </div>
      {state === 'offline' && <p className="side-card-computer-note">{offlineLabel(computer, Date.now())}</p>}
      {state === 'not-shared' && <p className="side-card-computer-note">{computerName} is not sharing its threads with this computer right now.</p>}
      {remote && <OpenInEditor />}
    </section>
  )
}

/**
 * The project, and the computer when it is another one ("acme-web · Mac mini"). On this computer the laptop icon
 * says where, so the name is left to the tooltip; a thread without a project shows the computer instead.
 */
function HeaderName({ project, computer, remote }: { project: string | null; computer: string; remote: boolean }) {
  const title = project ? `${project} on ${computer}` : computer
  return (
    <p className="side-card-device-name side-card-header-name" title={title}>
      {project && <span className="side-card-header-project">{project}</span>}
      {(remote || !project) && <span className="side-card-header-computer">{project ? ` · ${computer}` : computer}</span>}
    </p>
  )
}

function DeviceName({ name }: { name: string }) {
  return <p className="side-card-device-name" title={name}>{name}</p>
}

function DeviceMenuButton({ threadId, name, locked }: { threadId: string | null; name: string; locked: boolean }) {
  const draft = useAppStore((s) => s.composerWorkspaceDrafts[s.activeThreadId ?? '__blank__'])
  const thread = useAppStore((s) => s.threads.find((entry) => entry.id === s.activeThreadId))
  const setComposerWorkspaceDraft = useAppStore((s) => s.setComposerWorkspaceDraft)
  const localProjects = useAppStore((s) => s.projects)
  const workspace = composerWorkspaceFor(draft, thread, localProjects)

  const [menuOpen, setOpen] = useState(false)
  const { devices, notSharing, refresh } = useRunOnDevices()
  // Which computers have the draft's project: the composer's answer, from the same store.
  const lists = useComputerProjects()
  const places = draftProjectPlaces(workspace, localProjects, lists)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const model = buildDeviceMenu({ localName: name, devices, workspace, notSharing, places })
  const label = runOnLabel(name, devices, workspace.node)
  // Keep the menu visible for computers it can't run on too. Nothing can change mid-send.
  const interactive = !locked && hasDeviceChoices(model)
  const open = menuOpen && interactive
  const { menuRef, menuId, menuStyle, closeAndFocus, menuKeyDown, triggerKeyDown } = useSideCardMenu({
    open,
    setOpen,
    anchorRef: triggerRef,
    focusRef: triggerRef,
    sizeKey: model.runOn?.length ?? 0
  })

  // The list is read again each time the menu opens.
  useEffect(() => {
    if (open) refresh()
  }, [open, refresh])

  const chooseDevice = (id: string, projects?: 'loading' | 'failed') => {
    // A computer whose list could not be read: the list is read again, and the menu stays open on it.
    if (projects === 'failed') return void retryComputerProjects(id)
    closeAndFocus()
    const node = id === LOCAL_RUN_ON_ID ? undefined : id as NodeId
    if (node === workspace.node) {
      if (workspace.wantedNode !== undefined) setComposerWorkspaceDraft(threadId, workspaceStaying(workspace))
      return
    }
    // The project carries over only when the picked computer lists the same Git repository.
    setComposerWorkspaceDraft(threadId, workspaceOnDevice(workspace, localProjects, node))
  }

  const chooseWorkspace = (choice: WorkspaceChoice) => {
    setComposerWorkspaceDraft(threadId, workspaceDraftForChoice(workspace, choice))
    closeAndFocus()
  }

  if (!interactive) return <DeviceName name={label} />

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`side-card-device-button${open ? ' open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={triggerKeyDown}
      >
        <span className="side-card-device-label">{label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={menuRef}
            id={menuId}
            className="side-card-device-menu"
            role="menu"
            aria-label="Run on and workspace"
            data-tooltip-placement="outside"
            style={menuStyle}
            onKeyDown={menuKeyDown}
          >
            {model.runOn && (
              <div role="group" aria-labelledby={`${menuId}-run-on`}>
                <div id={`${menuId}-run-on`} className="side-card-device-group-label">Run on</div>
                {model.runOn.map((option) => (
                  <SideCardMenuRow
                    key={option.id}
                    icon={option.projects === 'loading' ? <Spinner size={14} /> : rowIcon(option.id === 'local' ? Laptop : Server)}
                    label={option.name}
                    active={option.active}
                    disabled={option.disabled}
                    reason={option.reason}
                    note={option.note ?? (option.projects === 'failed' ? <RefreshCw size={13} /> : undefined)}
                    onSelect={() => chooseDevice(option.id, option.projects)}
                    onFix={option.fix && (() => {
                      closeAndFocus()
                      openDevice(option.id)
                    })}
                  />
                ))}
              </div>
            )}
            <div role="group" aria-labelledby={`${menuId}-workspace`}>
              <div id={`${menuId}-workspace`} className="side-card-device-group-label">Workspace</div>
              {model.workspace.map((option) => (
                <SideCardMenuRow
                  key={option.id}
                  icon={rowIcon(WORKSPACE_ICONS[option.id])}
                  label={option.label}
                  active={option.active}
                  disabled={option.disabled}
                  reason={option.reason}
                  workspaceChoice={option.id}
                  onSelect={() => chooseWorkspace(option.id)}
                />
              ))}
            </div>
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
