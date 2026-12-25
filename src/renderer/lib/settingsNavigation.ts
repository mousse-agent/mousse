import { describeStatus, type InstanceSnapshot } from '../../shared/harness/status'
import type { NetEngineWay } from '../../shared/netEngine/local'
import { useAppStore } from '../stores/appStore'
import type { SettingsSectionId } from './settingsSearch'

let pendingRequest: { section: SettingsSectionId; anchor?: string } | undefined

/**
 * Opens settings at a section, whether or not the settings page is already mounted, and with
 * `anchor` brings that setting into view (as a search result does).
 */
export function openSettingsSection(section: SettingsSectionId, anchor?: string): void {
  pendingRequest = { section, anchor }
  useAppStore.getState().setSettingsOpen(true)
  window.dispatchEvent(new CustomEvent('mousse:settings-section', { detail: section }))
}

/** The section and setting requested, consumed together. */
export function takePendingSettingsRequest(): typeof pendingRequest {
  const request = pendingRequest
  pendingRequest = undefined
  return request
}

let pendingProject: string | undefined

export function openProjectSettings(projectId: string): void {
  pendingProject = projectId
  openSettingsSection('projects')
  window.dispatchEvent(new CustomEvent('mousse:settings-project', { detail: projectId }))
}

export function takePendingSettingsProject(): string | undefined {
  const project = pendingProject
  pendingProject = undefined
  return project
}

let pendingDevice: string | undefined

/** Opens Settings, Devices, and brings the row of one device (a node id) into view. */
export function openDevice(node: string): void {
  pendingDevice = node
  openSettingsSection('connections')
  window.dispatchEvent(new CustomEvent('mousse:settings-device', { detail: node }))
}

/** The device requested before Devices was shown, consumed once. */
export function takePendingDevice(): string | undefined {
  const node = pendingDevice
  pendingDevice = undefined
  return node
}

let pendingAddDevice: { way?: NetEngineWay } | undefined

/** Opens Settings, Devices, at Add a device; `way`: how the new device should connect, picked already. */
export function openAddDevice(way?: NetEngineWay): void {
  pendingAddDevice = way ? { way } : {}
  openSettingsSection('connections')
  window.dispatchEvent(new CustomEvent('mousse:settings-add-device'))
}

/** Add a device as it was asked for before Devices was shown, consumed once. */
export function takePendingAddDevice(): typeof pendingAddDevice {
  const pending = pendingAddDevice
  pendingAddDevice = undefined
  return pending
}

let pendingProvider: string | undefined

/**
 * Opens Settings, Providers, with one entry's card open (an instance id): a bot's Sign in. With
 * `anchor`, that setting of the entry is brought into view.
 */
export function openProvider(instanceId: string, anchor?: string): void {
  pendingProvider = instanceId
  openSettingsSection('providers', anchor)
  window.dispatchEvent(new CustomEvent('mousse:settings-provider', { detail: instanceId }))
}

/** The entry requested before Providers was shown, consumed once. */
export function takePendingProvider(): string | undefined {
  const instanceId = pendingProvider
  pendingProvider = undefined
  return instanceId
}

let pendingProvidersComputer: string | undefined

/**
 * Opens Settings, Providers, of another of the user's computers (a node id): where the models of a chat that runs there
 * are set up.
 */
export function openProvidersOf(node: string): void {
  pendingProvidersComputer = node
  openSettingsSection('providers')
  window.dispatchEvent(new CustomEvent('mousse:settings-providers-computer', { detail: node }))
}

/** The computer whose Providers were asked for before the page was shown, consumed once. */
export function takePendingProvidersComputer(): string | undefined {
  const node = pendingProvidersComputer
  pendingProvidersComputer = undefined
  return node
}

let pendingAddProvider: { andReturn: boolean } | undefined

/**
 * Opens Settings, Providers, with Add provider open. `andReturn`: Settings closes again with it, back to where it was
 * asked for (first-run setup's Add key, a message box with no AI connected).
 */
export function openAddProvider(options?: { andReturn?: boolean }): void {
  pendingAddProvider = { andReturn: options?.andReturn === true }
  openSettingsSection('providers')
  window.dispatchEvent(new CustomEvent('mousse:settings-add-provider'))
}

/** Where an AI is connected from a place that has none: an agent that only needs its sign-in, else Add provider. */
export function openConnectAi(snapshots: readonly InstanceSnapshot[] | undefined): void {
  // Shown with its sign-in, rather than offered as another account.
  const signedOut = snapshots?.find((entry) => entry.enabled.effective && entry.install.state === 'installed' && describeStatus(entry).nextStep?.action === 'sign_in')
  if (signedOut) openProvider(signedOut.instanceId)
  else openAddProvider({ andReturn: true })
}

/** Add provider as it was asked for before Providers was shown, consumed once. */
export function takePendingAddProvider(): typeof pendingAddProvider {
  const pending = pendingAddProvider
  pendingAddProvider = undefined
  return pending
}
