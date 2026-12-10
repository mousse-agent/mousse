import { useEffect, useState } from 'react'
import type {
  EffectiveAuthority,
  EffectiveAuthorityDiff,
  ExtensionLifecycleStatus,
  ExtensionManifest,
  ExtensionPermission,
  ExtensionTrustTier
} from '../../../shared/extensions/types'
import { CircleCheck } from '../../lib/icons'
import { Puzzle } from './extensionIcons'

/** One line of a permission review. `danger`: runs a program on this computer; `warn`: reaches the network or holds secrets. */
export interface AuthorityLine {
  key: string
  text: string
  detail?: string
  tone?: 'danger' | 'warn'
}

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
    {tier === 'official' && <CircleCheck className="extension-trust-check" size={12} strokeWidth={2} aria-hidden="true" />}
  </span>
}

/** The extension's validated logo (`data:` URL from MMS), falling back to the Mousse puzzle glyph. */
export function ExtensionLogo({ src, size = 'sm', name }: { src?: string; size?: 'sm' | 'lg'; name?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])
  const showImage = Boolean(src && src.startsWith('data:image/') && !failed)
  const glyphSize = size === 'lg' ? 20 : 16
  return <span className={`extension-glyph extension-logo-${size}${showImage ? ' has-logo' : ''}`} data-has-logo={showImage ? 'true' : 'false'}>
    {showImage
      ? <img src={src} alt={name ? `${name} logo` : ''} className="extension-logo-img" draggable={false} onError={() => setFailed(true)} />
      : <Puzzle size={glyphSize} strokeWidth={1.6} />}
  </span>
}

/** Alias kept for compact callers without a logo URL. */
export function ExtensionGlyph() {
  return <ExtensionLogo />
}

/** Status word for the Installed list; nothing when the extension simply works. */
export function statusLabel(status: ExtensionLifecycleStatus): { text: string; tone: 'warn' | 'bad' } | null {
  if (status === 'update-pending-approval') return { text: 'Update pending', tone: 'warn' }
  if (status === 'revoked') return { text: 'Revoked', tone: 'bad' }
  if (status === 'failed') return { text: 'Failed', tone: 'bad' }
  return null
}

/** Whether an authority lets the extension start programs on this computer. */
export const runsLocalProgram = (permissions: readonly ExtensionPermission[]): boolean =>
  permissions.includes('mcp:local-process') || permissions.includes('system:native-binary')

const PERMISSION_TEXT: Partial<Record<ExtensionPermission, string>> = {
  skills: 'Adds skills agents can load',
  'mcp:remote': 'Connects agents to an online tool server',
  sidePanel: 'Shows a side panel',
  'sidePanel:media': 'Plays files you pick in its panel',
  'sidePanel:keepAlive': 'Keeps its panel running while hidden',
  'agent:summon-panel': 'Agents can open its panel',
  secrets: 'Stores keys you enter',
  'workspace:read': 'Reads files in your projects',
  'workspace:write': 'Changes files in your projects'
}

/**
 * An authority in plain words, most serious first: local programs (with the exact command), network hosts, secret
 * slots, then the rest. The list is what the person approves; the install request carries the same object.
 */
export function describeAuthority(authority: EffectiveAuthority): AuthorityLine[] {
  const lines: AuthorityLine[] = []
  if (runsLocalProgram(authority.permissions) || authority.localCommands.length > 0) {
    const commands = authority.localCommands.map((command) => [command.command, ...command.args].join(' '))
    lines.push({ key: 'local', text: 'Runs a local program on your computer', detail: commands.length ? commands.join('\n') : undefined, tone: 'danger' })
  }
  const hosts = new Set<string>()
  for (const origin of authority.remoteOrigins) hosts.add(origin.replace(/^https:\/\//, ''))
  for (const permission of authority.permissions) if (permission.startsWith('network:')) hosts.add(permission.slice('network:'.length))
  if (hosts.size > 0) lines.push({ key: 'network', text: `Connects to ${[...hosts].sort().join(', ')}`, tone: 'warn' })
  if (authority.secretSlots.length > 0) lines.push({ key: 'secrets', text: `Keeps ${authority.secretSlots.length === 1 ? 'a secret' : `${authority.secretSlots.length} secrets`} you enter`, detail: authority.secretSlots.join(', '), tone: 'warn' })
  for (const permission of authority.permissions) {
    if (permission === 'secrets') continue
    const text = PERMISSION_TEXT[permission]
    if (text) lines.push({ key: permission, text })
  }
  return lines
}

/** What an update adds or changes, in the same words as an install review. */
export function describeAuthorityDiff(diff: EffectiveAuthorityDiff): AuthorityLine[] {
  const added = diff.added
  const changedCommands = diff.changed.localCommands
  return describeAuthority({
    permissions: added.permissions,
    localCommands: [...added.localCommands, ...changedCommands],
    remoteOrigins: added.remoteOrigins,
    secretSlots: added.secretSlots,
    panelCapabilities: [...added.panelCapabilities, ...diff.changed.panelCapabilities],
    summonablePanels: added.summonablePanels
  })
}

/** What an installed extension brings into Mousse, one line per kind. */
export function describeContributions(manifest: ExtensionManifest): AuthorityLine[] {
  const contributes = manifest.contributes ?? {}
  const lines: AuthorityLine[] = []
  const names = (list: Array<{ id: string; name?: string; title?: string }>) => list.map((item) => item.title ?? item.name ?? item.id).join(', ')
  if (contributes.skills?.length) lines.push({ key: 'c-skills', text: contributes.skills.length === 1 ? 'Skill' : `${contributes.skills.length} skills`, detail: names(contributes.skills) })
  if (contributes.mcpServers?.length) lines.push({ key: 'c-mcp', text: contributes.mcpServers.length === 1 ? 'MCP server' : `${contributes.mcpServers.length} MCP servers`, detail: names(contributes.mcpServers) })
  if (contributes.sidePanels?.length) lines.push({ key: 'c-panels', text: contributes.sidePanels.length === 1 ? 'Side panel' : `${contributes.sidePanels.length} side panels`, detail: names(contributes.sidePanels) })
  return lines
}

/** Case-insensitive match on any of the given texts. */
export const matchesQuery = (query: string, ...texts: Array<string | undefined>): boolean => {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return texts.some((text) => text?.toLowerCase().includes(needle))
}
