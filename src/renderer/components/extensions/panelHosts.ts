import { create } from 'zustand'
import type {
  ExtensionConnectionsView,
  ExtensionPanelCommand,
  ExtensionPanelOwnerKind,
  ExtensionPanelSessionSnapshot,
  ExtensionSidePanelContribution,
  ExtensionSummary
} from '../../../shared/extensions/types'
import type { ExtensionPanelTab } from '../../lib/surfaces'
import { panelOwnerKey, useExtensionsStore, type ExtensionPanelOpenRequest } from '../../stores/extensionsStore'

/**
 * What the two panel hosts (a thread's panel, a bot's side panel) share: which open sessions are theirs, which panels
 * their + offers, and opening one.
 *
 * A `thread`/`bot` session names its owner in its key. A `profile` session is one for the whole profile, so its key
 * names none: the owners it was opened in (from a host's + or an agent's summon) are remembered here, for this window.
 */

/** A panel one extension contributes, as a + menu lists it. */
export interface ExtensionPanelChoice {
  extensionId: string
  extensionName: string
  panel: ExtensionSidePanelContribution
}

interface PanelOwnersState {
  /** Owner keys (`thread:<id>`, `bot:<id>`) a profile session shows in, by session key. */
  owners: Record<string, string[]>
  add(sessionKey: string, ownerKey: string): void
}

export const useProfilePanelOwners = create<PanelOwnersState>((set) => ({
  owners: {},
  add: (sessionKey, ownerKey) => set((state) => {
    const current = state.owners[sessionKey] ?? []
    if (current.includes(ownerKey)) return state
    return { owners: { ...state.owners, [sessionKey]: [...current, ownerKey] } }
  })
}))

const panelOf = (summary: ExtensionSummary | undefined, panelId: string) =>
  summary?.record.manifest.contributes?.sidePanels?.find((panel) => panel.id === panelId)

/**
 * The owner's open panels in the order they opened, each named by its panel's title. A session of an extension no longer
 * installed (or a panel it no longer declares) has nothing to show and is left out.
 */
export function ownerPanelTabs(
  ownerKind: ExtensionPanelOwnerKind,
  ownerId: string,
  sessions: readonly ExtensionPanelSessionSnapshot[],
  installed: readonly ExtensionSummary[],
  profileOwners: Readonly<Record<string, readonly string[]>>
): ExtensionPanelTab[] {
  const ownerKey = panelOwnerKey(ownerKind, ownerId)
  const tabs: ExtensionPanelTab[] = []
  for (const session of sessions) {
    if (!session.open) continue
    const { key } = session
    const mine = key.scopeKind === 'profile'
      ? Boolean(profileOwners[session.sessionKey]?.includes(ownerKey))
      : key.scopeKind === ownerKind && key.scopeId === ownerId
    if (!mine) continue
    const summary = installed.find((entry) => entry.record.extensionId === key.extensionId)
    const panel = panelOf(summary, key.panelId)
    if (!summary || !panel) continue
    tabs.push({ sessionKey: session.sessionKey, extensionId: key.extensionId, extensionName: summary.record.manifest.name, panelId: key.panelId, title: panel.title })
  }
  return tabs
}

const choicesOf = (summary: ExtensionSummary): ExtensionPanelChoice[] =>
  (summary.record.manifest.contributes?.sidePanels ?? []).map((panel) => ({ extensionId: summary.record.extensionId, extensionName: summary.record.manifest.name, panel }))

/**
 * The panels a thread's + offers: those of ready extensions on for the thread. `project-only` needs the thread's project
 * turned on; a thread muted for it is off. Connections not read yet count as the policy alone (MMS decides at open).
 */
export function threadPanelChoices(
  installed: readonly ExtensionSummary[],
  connections: Readonly<Record<string, ExtensionConnectionsView>>,
  thread: { id: string | null; projectId?: string | null }
): ExtensionPanelChoice[] {
  return installed.flatMap((summary) => {
    const { record } = summary
    if (record.status !== 'ready') return []
    const view = connections[record.extensionId]
    const policy = view?.threadPolicy ?? record.threadPolicy
    if (policy === 'off') return []
    const override = thread.projectId ? view?.projectOverrides.find((entry) => entry.projectId === thread.projectId)?.enabled : undefined
    if (override === false) return []
    if (policy === 'project-only' && override !== true) return []
    if (thread.id && view?.mutedThreadIds.includes(thread.id)) return []
    return choicesOf(summary)
  })
}

/** The panels a bot's + offers: only ready extensions connected to that bot. */
export function botPanelChoices(installed: readonly ExtensionSummary[], botId: string): ExtensionPanelChoice[] {
  return installed.flatMap((summary) => (summary.record.status === 'ready' && summary.connectedBotIds.includes(botId) ? choicesOf(summary) : []))
}

/**
 * Opens a panel for its owner and brings it to the front there. A profile panel remembers the owner it opened in. Resolves
 * with the session key (null when MMS answered none).
 */
export async function openExtensionPanel(request: ExtensionPanelOpenRequest): Promise<string | null> {
  const store = useExtensionsStore.getState()
  await store.openPanel(request)
  const ownerKey = panelOwnerKey(request.ownerKind, request.ownerId)
  const sessionKey = useExtensionsStore.getState().activePanelSessionByOwner[ownerKey] ?? null
  if (sessionKey) rememberOwner(sessionKey, ownerKey)
  return sessionKey
}

function rememberOwner(sessionKey: string, ownerKey: string) {
  const session = useExtensionsStore.getState().openSessions.find((entry) => entry.sessionKey === sessionKey)
  // Only a profile session needs remembering; one not listed yet may be one, which costs nothing to keep.
  if (!session || session.key.scopeKind === 'profile') useProfilePanelOwners.getState().add(sessionKey, ownerKey)
}

/** An agent's (or the extension's) open: a profile session remembers the owner it opened in, focused or not. */
export function notePanelCommand(command: ExtensionPanelCommand): void {
  if (command.kind === 'open') rememberOwner(command.sessionKey, panelOwnerKey(command.ownerKind, command.ownerId))
}

/** The panel declaration behind an open session, for its keep-alive and title. */
export function sessionPanel(installed: readonly ExtensionSummary[], extensionId: string, panelId: string): ExtensionSidePanelContribution | undefined {
  return panelOf(installed.find((entry) => entry.record.extensionId === extensionId), panelId)
}

/** What a conversation's composer gets from a panel: its title, then the text. */
export function panelInputText(title: string, text: string): string {
  return `From ${title}:\n${text}`
}

let notedApi: unknown = null
/**
 * Listens once per window for panel commands, so a profile panel an agent opens (focused or not) is remembered for its
 * owner whichever host is on screen. Panel hosts call it when they mount; calling it again does nothing.
 */
export function followPanelCommandOwners(): void {
  const extensions = window.mousse?.extensions
  if (!extensions || notedApi === extensions) return
  notedApi = extensions
  extensions.onPanelCommand(notePanelCommand)
}

/** Forgets the one listener, for tests that install a new `window.mousse`. */
export function resetPanelHostsForTests(): void {
  notedApi = null
  useProfilePanelOwners.setState({ owners: {} })
}
