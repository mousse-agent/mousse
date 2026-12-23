import type { NodeId } from '../../../shared/net'
import type { ProjectListFailure } from '../../../shared/bridge/computerProjects'
import type { DraftProjectPlaces } from '../../lib/addToMachine'
import { computerProjectsOf, type ComputerListsView } from '../../lib/computerProjects'
import { cannotRun } from '../../lib/cannotRun'
import { isKnownComputer, isOtherComputer } from '../../lib/computers'
import { worksOnThreads, type Device } from '../../lib/netDevices'
import type { ComposerWorkspace } from '../../lib/newThread'

export const LOCAL_DEVICE_FALLBACK_NAME = 'This computer'

/** The id of the row for this computer; every other row is the device's node id. */
export const LOCAL_RUN_ON_ID = 'local'

export type WorkspaceChoice = 'checkout' | 'worktree'

export interface RunOnOption {
  id: string
  name: string
  /** Where the thread will run. */
  active: boolean
  disabled: boolean
  /** What stands in the way, in a word or two at the row's end (`cannotRun`): Offline, No access, Asked. */
  note?: string
  /** What to do about that is on its card in Settings → Devices, which picking the row opens. */
  fix?: true
  /** Why the row cannot be picked; shown as its tooltip and accessible name. */
  reason?: string
  /**
   * Whether it has the draft's project is not known yet: its list is being read (the row is disabled, with a spinner),
   * or could not be read (picking the row reads it again).
   */
  projects?: 'loading' | 'failed'
}

export interface WorkspaceOption {
  id: WorkspaceChoice
  label: string
  active: boolean
  disabled: boolean
  reason?: string
}

export interface DeviceMenuModel {
  /** This computer first, followed by other computers. Null with no other computer to show. */
  runOn: RunOnOption[] | null
  workspace: WorkspaceOption[]
}

/** Name shown for this computer. */
export function localDeviceName(deviceName: string | undefined | null): string {
  return deviceName?.trim() || LOCAL_DEVICE_FALLBACK_NAME
}

function isOfflineRemoteComputer(device: Device): boolean {
  return isOtherComputer(device) && device.state === 'closed' && (device.computerStatus?.kind ?? 'offline') === 'offline'
}

/** The device a draft names, connected or not, so a stale pick can still be named. */
export function deviceForNode(devices: readonly Device[], node: NodeId | undefined): Device | undefined {
  return node ? devices.find((device) => device.node === node && !device.self) : undefined
}

/** Name on the computer button: the picked computer, or this one. */
export function runOnLabel(localName: string, devices: readonly Device[], node: NodeId | undefined): string {
  return node ? deviceForNode(devices, node)?.name ?? 'Unavailable computer' : localName
}

/**
 * Why no other computer can be picked: routing asks for this computer's own grant to work on threads, which only the
 * computer that manages the user's devices can give. The other computers are not asked to grant anything.
 */
export function thisComputerLacksGrant(localName: string): string {
  return `${localName} cannot work on threads on other computers yet. Turn on Works on threads for ${localName} in Settings, Devices, on the computer that manages your devices.`
}

/** Why a computer that stopped sharing cannot be picked: its owner switch is off, or it blocked this computer. */
export function notSharingReason(name: string): string {
  return `${name} is not sharing its threads with this computer. Turn on "Let my other devices work here" on ${name}, in Settings, Devices, or unblock this computer there.`
}

/**
 * The Run on rows: this computer first, then the computers a chat can run on, the ones that need something first, with
 * what and where that is done, and the ones to wait for (offline, still connecting).
 */
export function buildRunOnOptions(input: {
  localName: string
  devices: readonly Device[]
  node?: NodeId
  /** Computers whose rows say they stopped sharing their threads with this one. */
  notSharing?: ReadonlySet<string>
}): RunOnOption[] {
  // Routing checks the caller's own grant (this computer's row of `bridge.nodes`); a list without this row is from an older daemon.
  const self = input.devices.find((device) => device.self)
  const granted = !self || worksOnThreads(self)
  const rows = input.devices.filter(isKnownComputer).map((device): RunOnOption => {
    const { node: id, name } = device
    const active = id === input.node
    const row = { id, name, active }
    const why = cannotRun(device)
    if (why) return { ...row, disabled: true, note: why.note, reason: why.fix ? `${why.reason}. Click to open its card in Settings, Devices.` : why.reason, ...(why.fix ? { fix: true } : {}) }
    // A pick that is already made stays, so a person can see where the chat runs and leave it.
    if (active) return { ...row, disabled: false }
    if (!granted) return { ...row, disabled: true, reason: thisComputerLacksGrant(input.localName) }
    if (input.notSharing?.has(id)) return { ...row, disabled: true, reason: notSharingReason(name) }
    return { ...row, disabled: false }
  })
  const rank = ({ note, fix }: RunOnOption) => (fix ? 1 : note ? 2 : 0)
  return [
    { id: LOCAL_RUN_ON_ID, name: input.localName, active: !input.node, disabled: false },
    ...rows.sort((one, other) => rank(one) - rank(other))
  ]
}

/** Whether a chat can be moved to another computer now: the Run on menu offers it (connected, sharing, allowed). */
export function canMoveTo(devices: readonly Device[], notSharing: ReadonlySet<string> | undefined, node: NodeId): boolean {
  return buildRunOnOptions({ localName: '', devices, notSharing }).some((option) => option.id === node && !option.disabled)
}

/** Show Run on when there is another computer to list or the draft already names one. */
export function canPickComputer(devices: readonly Device[], node: NodeId | undefined): boolean {
  return Boolean(node) || devices.some(isKnownComputer)
}

/** The workspace choice a draft stands for. A worktree needs a project, as in the composer toolbar. */
export function activeWorkspaceChoice(workspace: ComposerWorkspace): WorkspaceChoice {
  return workspace.projectId && workspace.worktreeEnabled ? 'worktree' : 'checkout'
}

/** The draft to store when a choice is picked; everything else it holds (project, computer, Private) is kept. */
export function workspaceDraftForChoice(workspace: ComposerWorkspace, choice: WorkspaceChoice): ComposerWorkspace {
  return { ...workspace, worktreeEnabled: choice === 'worktree', worktreePicked: true }
}

/** True when the menu offers a choice or shows why a computer can't be picked. */
export function hasDeviceChoices(model: DeviceMenuModel): boolean {
  return model.workspace.some((option) => !option.disabled) ||
    (model.runOn ?? []).some((option) => option.note || (!option.disabled && !option.active))
}

/** Accessible name of a row: its label, plus why it is unavailable. */
export function menuRowLabel(label: string, reason: string | undefined): string {
  return reason ? `${label}, ${reason.toLowerCase()}` : label
}

/** A computer whose list is being read, or could not be read: whether it has the project is not known yet. */
export const readingProjects = (name: string): string => `Reading ${name}’s projects…`
export function projectsUnread(name: string, failure: ProjectListFailure = 'error'): string {
  if (failure === 'denied') return `${name} isn’t sharing its projects with this computer`
  if (failure === 'update') return `${name} needs an update`
  return `Couldn’t read ${name}’s projects`
}

/** A computer whose projects a list of every computer's projects cannot show now, and what to say of it. */
export interface UnreadComputer {
  node: string
  text: string
  loading: boolean
  /** Reading it again can help. */
  retry: boolean
}

/** The other computers whose projects are not known: a project picker names them, so none is missing without a word. */
export function unreadComputers(devices: readonly Device[], lists: ComputerListsView): UnreadComputer[] {
  return devices.filter(isOtherComputer).flatMap((device): UnreadComputer[] => {
    const { node, name } = device
    const list = computerProjectsOf(lists, node)
    if (list.kind === 'ready') return []
    // Why it will not say comes before being offline; an offline computer is not being read, and Retry cannot reach it.
    if (list.kind === 'failed' && list.failure !== 'error') return [{ node, text: projectsUnread(name, list.failure), loading: false, retry: false }]
    if (isOfflineRemoteComputer(device)) return [{ node, text: `${name} is offline`, loading: false, retry: false }]
    if (list.kind === 'failed') return [{ node, text: projectsUnread(name), loading: false, retry: true }]
    return [{ node, text: readingProjects(name), loading: true, retry: false }]
  })
}

/**
 * The Run on rows for a draft with a project: the computers that have it and the ones whose list is
 * loading (disabled, with a spinner) or failed (picking it reads the list again). The computer picked stays listed, so
 * a person can see where the chat runs and leave it. One that needs something first keeps its row while whether it has
 * the project can't be known.
 */
export function runOnWithProject(options: readonly RunOnOption[], places: DraftProjectPlaces): RunOnOption[] {
  const rows: RunOnOption[] = []
  for (const option of options) {
    if (option.active) {
      rows.push(option)
      continue
    }
    const place = option.id === LOCAL_RUN_ON_ID
      ? (places.here ? 'yes' : 'no')
      : places.computers.get(option.id) ?? places.unlisted
    if (place === 'yes') rows.push(option)
    // One to wait for can only be shown for a project it was last known to have.
    else if (option.note && !option.fix) continue
    // A row that cannot be picked for another reason keeps that reason.
    else if (place === 'loading') rows.push(option.disabled ? option : { ...option, disabled: true, projects: 'loading', reason: readingProjects(option.name) })
    else if (place === 'failed') rows.push(option.disabled ? option : { ...option, projects: 'failed', reason: `${projectsUnread(option.name)}. Click to try again.` })
  }
  return rows
}

/**
 * Rows of the new-thread menu: where it runs, and whether it starts in a new worktree. With the draft's project
 * (`places`) the Run on rows are the composer's (`runOnWithProject`).
 */
export function buildDeviceMenu(input: {
  localName: string
  devices: readonly Device[]
  workspace: ComposerWorkspace
  notSharing?: ReadonlySet<string>
  places?: DraftProjectPlaces
}): DeviceMenuModel {
  const hasProject = Boolean(input.workspace.projectId)
  const choice = activeWorkspaceChoice(input.workspace)
  const noProject = hasProject ? undefined : 'Needs a project'
  return {
    // A private chat runs on this computer only (`Thread.localOnly`): there is nothing to pick.
    runOn: !input.workspace.localOnly && canPickComputer(input.devices, input.workspace.node)
      ? runOnRows(input)
      : null,
    workspace: [
      { id: 'checkout', label: 'Current checkout', active: choice === 'checkout', disabled: !hasProject, reason: noProject },
      { id: 'worktree', label: 'New worktree', active: choice === 'worktree', disabled: !hasProject, reason: noProject }
    ]
  }
}

/** The Run on rows the composer and the side card both show, filtered by project when one is selected. */
export function runOnRows(input: {
  localName: string
  devices: readonly Device[]
  workspace: Pick<ComposerWorkspace, 'node'>
  notSharing?: ReadonlySet<string>
  places?: DraftProjectPlaces
}): RunOnOption[] {
  const all = buildRunOnOptions({ localName: input.localName, devices: input.devices, node: input.workspace.node, notSharing: input.notSharing })
  return input.places ? runOnWithProject(all, input.places) : all
}
