import { useEffect, useState } from 'react'
import type {
  EffectiveAuthority,
  EffectiveAuthorityDiff,
  ExtensionLifecycleStatus,
  ExtensionPermission,
  ExtensionSettingContribution,
  ExtensionSummary,
  ExtensionTrustTier
} from '../../../shared/extensions/types'
import { BadgeCheck, CircleArrowUp, Settings } from '../../lib/icons'
import { useBotsStore } from '../../stores/botsStore'
import { BotFace } from '../bots/face/BotFace'
import { RowMenu } from '../integrations/RowMenu'
import { MoreDetails, Switch } from '../settings/SettingsRow'
import { missingSomewhere, useShownBotId, useShownComputer } from './extensionComputers'
import { Puzzle } from './extensionIcons'

export const TRUST_LABELS: Record<ExtensionTrustTier, string> = {
  official: 'Official',
  verified: 'Verified',
  community: 'Community',
  local: 'Local'
}

/** The publisher and its trust tier, side by side in a row's description. */
export function TrustBadge({ tier }: { tier: ExtensionTrustTier }) {
  return <span className={`extension-trust extension-trust-${tier}`} data-trust={tier}>
    {TRUST_LABELS[tier]}
    {tier === 'official' && <BadgeCheck className="extension-trust-check" size={13} aria-hidden="true" />}
  </span>
}

/** The extension's validated logo (`data:` URL from MMS), falling back to the Mousse puzzle glyph. */
export function ExtensionLogo({ src, size = 'sm', name }: { src?: string; size?: 'sm' | 'lg' | 'xl'; name?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])
  const showImage = Boolean(src && src.startsWith('data:image/') && !failed)
  const glyphSize = { sm: 18, lg: 20, xl: 36 }[size]
  return <span className={`extension-glyph extension-logo-${size}${showImage ? ' has-logo' : ''}`} data-has-logo={showImage ? 'true' : 'false'}>
    {showImage
      ? <img src={src} alt={name ? `${name} logo` : ''} className="extension-logo-img" draggable={false} onError={() => setFailed(true)} />
      : <Puzzle size={glyphSize} strokeWidth={1.6} />}
  </span>
}

/** "Mousse ✓" or "Acme · Verified": who made it, and who vouches for that. */
export function Maker({ publisher, tier }: { publisher: string; tier: ExtensionTrustTier }) {
  return <span className="extension-maker" data-trust={tier}>
    {publisher}{' '}
    {tier === 'official'
      ? <BadgeCheck className="extension-trust-check" size={14} aria-label="Official" />
      : `· ${tier === 'local' ? 'From a file' : TRUST_LABELS[tier]}`}
  </span>
}

/** Status word for a bot's About page; nothing when the extension simply works. */
export function statusLabel(status: ExtensionLifecycleStatus): { text: string; tone: 'warn' | 'bad' } | null {
  if (status === 'update-pending-approval') return { text: 'Update pending', tone: 'warn' }
  if (status === 'revoked') return { text: 'Revoked', tone: 'bad' }
  if (status === 'failed') return { text: 'Failed', tone: 'bad' }
  return null
}

type StatusLine = { text: string; tone?: 'warn' | 'bad' }

/** What is wrong with an installed extension, or waits for the person, in one line. Its accounts say so themselves. */
export function extensionProblem({ record }: ExtensionSummary): StatusLine | null {
  if (record.status === 'revoked') return { text: record.revocation?.reason ? `Withdrawn: ${record.revocation.reason}` : 'Withdrawn by its source', tone: 'bad' }
  if (record.status === 'failed') return { text: record.failure?.message ?? 'Couldn’t start', tone: 'bad' }
  if (record.status === 'update-pending-approval') return { text: 'An update is waiting for your OK', tone: 'warn' }
  return null
}

function stoppedAccounts(accounts: ExtensionSummary['accounts']): StatusLine | null {
  const stopped = accounts.filter((account) => account.status === 'needs_sign_in')
  if (stopped.length === 0) return null
  const text = stopped.length === accounts.length ? 'Stopped working' : stopped.length === 1 ? `${stopped[0]!.email} stopped working` : `${stopped.length} of ${accounts.length} accounts stopped working`
  return { text, tone: 'warn' }
}

/** The required settings nobody gave a value yet, accounts first. */
export function missingSettingsOf({ record, missingSettings }: ExtensionSummary): ExtensionSettingContribution[] {
  const missing = (record.manifest.contributes?.settings ?? []).filter((setting) => missingSettings.includes(setting.key))
  return [...missing.filter((setting) => setting.kind === 'accounts'), ...missing.filter((setting) => setting.kind !== 'accounts')]
}

/** A row's one line. It never says "Connected": Mousse doesn't check a key, and an account says whose it is. */
export function extensionStatusLine(summary: ExtensionSummary): StatusLine {
  const problem = extensionProblem(summary)
  const wrong = problem?.tone === 'bad' ? problem : stoppedAccounts(summary.accounts) ?? problem
  if (wrong) return wrong
  const missing = missingSettingsOf(summary)
  if (missing.length > 0) return { text: missing.some((setting) => setting.kind === 'accounts' || setting.kind === 'secret' || setting.kind === 'secretPool') ? 'Not connected yet' : 'Not set up yet' }
  const { accounts, record } = summary
  if (accounts.length > 0) return { text: accounts.length === 1 ? accounts[0]!.email : `${accounts.length} accounts` }
  return { text: record.manifest.description ?? `Made by ${summary.publisherName ?? record.manifest.publisher}` }
}

/** One thing an extension does on a computer, in plain words. */
export interface AuthorityLine {
  key: string
  text: string
  /** The exact commands behind it. */
  commands?: string[]
}

const PERMISSION_TEXT: Partial<Record<ExtensionPermission, string>> = {
  skills: 'Adds instructions for your agents',
  sidePanel: 'Adds a side panel',
  'sidePanel:media': 'Plays files you pick in its panel',
  'sidePanel:keepAlive': 'Keeps its panel running while hidden',
  'agent:summon-panel': 'Your agents can open its panel',
  'workspace:read': 'Reads files in your projects',
  'workspace:write': 'Changes files in your projects'
}

const commandLines = (commands: EffectiveAuthority['localCommands']): string[] =>
  [...new Set(commands.map((command) => [command.command, ...command.args].join(' ')))]

/**
 * An authority in plain words, programs first. The list is what the person approves; the install request carries the same
 * object. `place`: which computer, in a sentence. A program can reach any site, so the sites are the ones it names, never "only" those.
 */
export function describeAuthority(authority: EffectiveAuthority, place = 'this computer'): AuthorityLine[] {
  const { permissions, localCommands, remoteOrigins, secretSlots } = authority
  const lines: AuthorityLine[] = []
  if (localCommands.length > 0 || permissions.includes('mcp:local-process') || permissions.includes('system:native-binary')) {
    lines.push({ key: 'local', text: `Runs as a program on ${place}`, commands: commandLines(localCommands) })
  }
  const hosts = new Set(remoteOrigins.map((origin) => origin.replace(/^https:\/\//, '')))
  for (const permission of permissions) if (permission.startsWith('network:')) hosts.add(permission.slice('network:'.length))
  if (hosts.size > 0) lines.push({ key: 'network', text: `Connects to ${[...hosts].sort().join(', ')}` })
  if (secretSlots.length > 0) lines.push({ key: 'secrets', text: `Keeps what you enter on ${place}` })
  for (const permission of permissions) {
    const text = PERMISSION_TEXT[permission]
    if (text) lines.push({ key: permission, text })
  }
  return lines
}

/** What an update adds or changes to what the person approved `before`. */
export function describeAuthorityDiff({ added, changed }: EffectiveAuthorityDiff, before: EffectiveAuthority, place = 'this computer'): AuthorityLine[] {
  const lines = describeAuthority({ ...added, localCommands: [...added.localCommands, ...changed.localCommands] }, place).map((line) => {
    if (line.key === 'local' && before.localCommands.length > 0) return { ...line, text: added.localCommands.length > 0 ? `Runs another program on ${place}` : `Changes the program it runs on ${place}` }
    if (line.key === 'secrets' && before.secretSlots.length > 0) return { ...line, text: 'Asks you for another key or sign-in' }
    return line
  })
  if ([...added.panelCapabilities, ...changed.panelCapabilities].length > 0 && !added.permissions.includes('sidePanel')) lines.push({ key: 'panel', text: 'Its side panel can do more than before' })
  return lines
}

/** One line of an authority, with its exact commands folded. */
export function AuthorityText({ line: { text, commands = [] } }: { line: AuthorityLine }) {
  return <>
    {text}
    {commands.length > 0 && <MoreDetails label={commands.length === 1 ? 'Show the command' : 'Show the commands'}><code className="extension-review-command">{commands.join('\n')}</code></MoreDetails>}
  </>
}

/** At most this many faces, then one "+N". */
const FACES_SHOWN = 3

/** The faces of the bots that can use an extension. */
export function ExtensionBotFaces({ botIds }: { botIds: readonly string[] }) {
  const bots = useExtensionBots()
  const botIdHere = useShownBotId()
  const shown = botIds.flatMap((id) => bots.find((bot) => bot.id === botIdHere(id)) ?? [])
  if (shown.length === 0) return null
  const label = shown.map((bot) => bot.name).join(', ')
  return <span className="extension-bots" role="img" aria-label={`Bots that can use it: ${label}`} title={label}>
    {shown.slice(0, FACES_SHOWN).map((bot) => <BotFace key={bot.id} look={bot.look} state="idle" size={20} view="head" still />)}
    {shown.length > FACES_SHOWN && <span>+{shown.length - FACES_SHOWN}</span>}
  </span>
}

/** This window's bots, read once if nothing read them yet. */
export function useExtensionBots() {
  const bots = useBotsStore((state) => state.bots)
  const loaded = useBotsStore((state) => state.loaded)
  useEffect(() => { if (!loaded) void useBotsStore.getState().refresh() }, [loaded])
  return bots
}

/** The version an installed extension can move to, with what is new in it. */
export function updateOf({ record, availableUpdate }: ExtensionSummary): { version: string; notes?: string } | undefined {
  if (record.status === 'revoked') return undefined
  const version = record.pendingUpdate?.version ?? availableUpdate?.version
  if (!version) return undefined
  return { version, ...(availableUpdate?.version === version && availableUpdate.notes ? { notes: availableUpdate.notes } : {}) }
}

/** What the page can do with an installed extension, wherever it is listed. */
export interface ExtensionActions {
  /** The extensions a change is running on. */
  pending: ReadonlySet<string>
  open: (extensionId: string) => void
  /** Opens it at its settings. */
  openSettings: (extensionId: string) => void
  toggle: (summary: ExtensionSummary, enabled: boolean) => void
  /** Updates it, or shows what an update asks for first. */
  update: (summary: ExtensionSummary) => void
  rollback: (summary: ExtensionSummary) => void
  uninstall: (summary: ExtensionSummary) => void
  /** Offers it for the person's other computers; absent without any. */
  installElsewhere?: (summary: ExtensionSummary) => void
}

/** Update, where there is one: an icon and its word in a list, the lit button on its own page (`page`). */
export function ExtensionUpdateButton({ summary, actions, page = false }: { summary: ExtensionSummary; actions: ExtensionActions; page?: boolean }) {
  const { record } = summary
  const next = updateOf(summary)
  if (!next) return null
  return <button type="button" className={page ? 'extension-primary' : 'extension-quiet-btn'} data-action="update" title={`Update to ${next.version}`}
    aria-label={`Update ${record.manifest.name}`} disabled={actions.pending.has(record.extensionId)} onClick={() => actions.update(summary)}>
    <CircleArrowUp size={page ? 16 : 15} aria-hidden="true" /><span>Update</span>
  </button>
}

/** ⋯ of an installed extension. Going back a version is offered on its own page (`page`). */
export function ExtensionMenu({ summary, actions, page = false }: { summary: ExtensionSummary; actions: ExtensionActions; page?: boolean }) {
  const { record } = summary
  const { computers } = useShownComputer()
  return <RowMenu label={`More actions for ${record.manifest.name}`} iconSize={17} disabled={actions.pending.has(record.extensionId)} items={[
    ...(actions.installElsewhere && record.source.kind === 'registry' && missingSomewhere(computers, record.extensionId) ? [{ label: 'Install on other computers…', action: 'install-elsewhere', onSelect: () => actions.installElsewhere!(summary) }] : []),
    ...(page && record.rollback ? [{ label: `Go back to ${record.rollback.version}`, action: 'rollback', onSelect: () => actions.rollback(summary) }] : []),
    { label: 'Uninstall', action: 'uninstall', danger: true, onSelect: () => actions.uninstall(summary) }
  ]} />
}

/** Update, the gear and ⋯ of an installed extension, in both lists. */
export function ExtensionRowControls({ summary, actions }: { summary: ExtensionSummary; actions: ExtensionActions }) {
  const { record } = summary
  return <>
    <ExtensionUpdateButton summary={summary} actions={actions} />
    <span className="extension-row-icons">
      <button type="button" className="settings-icon-btn" data-action="open-settings" title="Settings" aria-label={`${record.manifest.name} settings`}
        onClick={() => actions.openSettings(record.extensionId)}><Settings size={16} aria-hidden="true" /></button>
      <ExtensionMenu summary={summary} actions={actions} />
    </span>
  </>
}

export function ExtensionSwitch({ summary, actions }: { summary: ExtensionSummary; actions: ExtensionActions }) {
  const { record } = summary
  return <Switch checked={record.status !== 'disabled' && record.status !== 'revoked' && record.status !== 'failed'} label={record.manifest.name} disabled={actions.pending.has(record.extensionId) || record.status === 'revoked'}
    onChange={(next) => actions.toggle(summary, next)} />
}

/** Case-insensitive match on any of the given texts. */
export const matchesQuery = (query: string, ...texts: Array<string | undefined>): boolean => {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return texts.some((text) => text?.toLowerCase().includes(needle))
}
