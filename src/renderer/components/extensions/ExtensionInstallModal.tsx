import { useState } from 'react'
import type { EffectiveAuthority, ExtensionCatalogListing, ExtensionSummary, ExtensionTrustTier } from '../../../shared/extensions/types'
import { AlertTriangle } from '../../lib/icons'
import { extensionErrorText, useExtensionsStore, type InspectedLocalPackage } from '../../stores/extensionsStore'
import { Modal } from '../ui/Modal'
import { MoreDetails } from '../settings/SettingsRow'
import { describeAuthority, describeAuthorityDiff, ExtensionLogo, MadeBy, type AuthorityLine } from './extensionUi'

/** What the review sheet is for: a marketplace install, a sideloaded package, or an update that asks for more. */
export type ExtensionInstallTarget =
  | { kind: 'registry'; listing: ExtensionCatalogListing }
  | { kind: 'local'; path: string; inspected: InspectedLocalPackage }
  | { kind: 'update'; summary: ExtensionSummary }

interface Review {
  name: string
  publisher: string
  tier: ExtensionTrustTier
  version: string
  iconDataUrl?: string
  /** Exactly what the confirm button approves. */
  authority: EffectiveAuthority
  lines: AuthorityLine[]
  note?: string
  confirmLabel: string
}

function reviewOf(target: ExtensionInstallTarget): Review | null {
  if (target.kind === 'registry') {
    const resolved = target.listing.resolved
    if (!resolved) return null
    return {
      name: target.listing.entry.name,
      publisher: target.listing.publisher.displayName,
      tier: target.listing.publisher.trustTier,
      version: resolved.version,
      iconDataUrl: target.listing.iconDataUrl,
      authority: resolved.effectiveAuthority,
      lines: describeAuthority(resolved.effectiveAuthority),
      confirmLabel: 'Install'
    }
  }
  if (target.kind === 'local') {
    const { manifest, effectiveAuthority, claimedByRegistries } = target.inspected
    return {
      name: manifest.name,
      publisher: manifest.publisher,
      tier: 'local',
      version: manifest.version,
      iconDataUrl: target.inspected.iconDataUrl,
      authority: effectiveAuthority,
      lines: describeAuthority(effectiveAuthority),
      note: claimedByRegistries.length > 0 ? 'Replaces the marketplace version of this extension on this computer.' : undefined,
      confirmLabel: 'Install'
    }
  }
  const { record } = target.summary
  const pending = record.pendingUpdate
  if (!pending) return null
  return {
    name: record.manifest.name,
    publisher: target.summary.publisherName ?? record.manifest.publisher,
    tier: record.trustTier,
    version: pending.version,
    iconDataUrl: target.summary.iconDataUrl,
    authority: pending.approvedAuthority,
    lines: describeAuthorityDiff(pending.authorityDiff, record.approvedAuthority),
    confirmLabel: 'Approve update'
  }
}

/**
 * The review before anything is installed or widened. It lists what the package may do, programs first with their exact
 * command folded, and the confirm button sends exactly the authority shown: MMS refuses the install if the package
 * derives anything else. A program from a publisher nobody vouches for carries one warning.
 */
export function ExtensionInstallModal({ target, onClose, onDone }: {
  target: ExtensionInstallTarget
  onClose: () => void
  onDone?: (extensionId: string) => void
}) {
  const install = useExtensionsStore((s) => s.install)
  const update = useExtensionsStore((s) => s.update)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const review = reviewOf(target)
  const warned = review && (review.tier === 'community' || review.tier === 'local') && review.lines.some((line) => line.key === 'local')

  const confirm = async () => {
    if (!review) return
    setBusy(true)
    setError(null)
    try {
      if (target.kind === 'registry') {
        await install({ source: 'registry', registryId: target.listing.registryId, extensionId: target.listing.entry.id, version: review.version, approvedAuthority: review.authority })
        onDone?.(target.listing.entry.id)
      } else if (target.kind === 'local') {
        await install({
          source: 'local',
          path: target.path,
          approvedAuthority: review.authority,
          expectedSha256: target.inspected.sha256,
          ...(target.inspected.claimedByRegistries.length > 0 ? { developerOverride: true } : {})
        })
        onDone?.(target.inspected.manifest.id)
      } else {
        await update({
          extensionId: target.summary.record.extensionId,
          expectedGeneration: target.summary.record.generation,
          approvedAuthority: review.authority,
          ...(target.summary.record.pendingUpdate?.sha256 ? { expectedSha256: target.summary.record.pendingUpdate.sha256 } : {})
        })
        onDone?.(target.summary.record.extensionId)
      }
      onClose()
    } catch (cause) {
      setError(extensionErrorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const title = review ? `${target.kind === 'update' ? 'Update' : 'Install'} ${review.name}` : 'Install extension'
  return <Modal open title={title} hideTitle onClose={onClose} closeDisabled={busy} className="extension-install-modal"
    footer={review ? <>
      <button type="button" className="settings-btn" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="button" className="settings-btn" data-action="confirm-install" disabled={busy} onClick={() => void confirm()}>{review.confirmLabel}</button>
    </> : undefined}>
    {!review ? <p className="settings-muted">Nothing here fits this computer.</p> : <>
      <div className="extension-review-head">
        <ExtensionLogo src={review.iconDataUrl} size="lg" name={review.name} />
        <div className="extension-review-title">
          <span className="extension-review-name">{review.name}</span>
          <MadeBy publisher={review.publisher} tier={review.tier} />
        </div>
      </div>
      {warned && <p className="extension-review-warning" role="note"><AlertTriangle size={16} aria-hidden="true" />This can run programs on your computer. Only install it if you trust who made it.</p>}
      {review.lines.length === 0
        ? <p className="settings-muted extension-review-empty">{target.kind === 'update' ? 'Asks for nothing new.' : 'Asks for nothing beyond its own files.'}</p>
        : <>
          {target.kind === 'update' && <h4 className="extension-review-new">New in version {review.version}</h4>}
          <ul className="extension-review-list" aria-label={target.kind === 'update' ? 'New in this update' : 'What it does'}>
            {review.lines.map((line) => <li key={line.key} data-authority={line.key}>
              {line.text}
              {line.commands && line.commands.length > 0 && <MoreDetails label={line.commands.length === 1 ? 'Show the command' : 'Show the commands'}><code className="extension-review-command">{line.commands.join('\n')}</code></MoreDetails>}
            </li>)}
          </ul>
        </>}
      {review.note && <p className="settings-status-warn extension-review-note">{review.note}</p>}
      {error && <p className="settings-status-bad extension-review-error" role="alert">{error}</p>}
    </>}
  </Modal>
}
