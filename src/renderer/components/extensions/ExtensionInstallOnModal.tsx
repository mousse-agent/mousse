import { useEffect, useReducer, useRef, useState } from 'react'
import type { EffectiveAuthority, ExtensionTrustTier } from '../../../shared/extensions/types'
import { AlertTriangle, Laptop, Loader2, Monitor } from '../../lib/icons'
import { extensionErrorText, extensionsOf } from '../../stores/extensionsStore'
import { platformWord } from '../netEngine/page/versions'
import { Modal } from '../ui/Modal'
import { Checkbox } from '../ui/Tick'
import { installedOn, placeOf, useShownComputer, type ExtensionComputer } from './extensionComputers'
import { AuthorityText, describeAuthority, ExtensionLogo, Maker, missingSettingsOf, type AuthorityLine } from './extensionUi'

/** A marketplace extension to put on computers. */
export interface ExtensionOffer {
  registryId: string
  extensionId: string
  name: string
  iconDataUrl?: string
  publisher: string
  tier: ExtensionTrustTier
}

/** Whether it can go on a computer: the release for it with what it may do there, or why not. */
type Fit = { version: string; authority: EffectiveAuthority } | { why: string; checking?: boolean }

function fitOf(offer: ExtensionOffer, computer: ExtensionComputer): Fit {
  if (computer.away) return { why: computer.away[0]!.toUpperCase() + computer.away.slice(1) }
  if (installedOn(computer, offer.extensionId)) return { why: 'Installed' }
  const { loaded, readError, registries, catalogLoaded, catalogError, catalogListings, staleRegistryIds } = extensionsOf(computer.node).getState()
  if (readError || catalogError) return { why: 'Couldn’t read its marketplace' }
  if (!loaded || !catalogLoaded) return { why: 'Checking…', checking: true }
  const listing = catalogListings.find((row) => row.registryId === offer.registryId && row.entry.id === offer.extensionId)
  if (!listing) return { why: registries.some((registry) => registry.id === offer.registryId) ? 'Not in its marketplace yet' : 'Source not added there' }
  if (listing.revoked) return { why: 'Withdrawn by its source' }
  if (!listing.resolved) return { why: computer.platform ? `Not for ${platformWord(computer.platform)}` : 'Not available for it' }
  if (staleRegistryIds.includes(offer.registryId)) return { why: 'Its marketplace is out of date' }
  return { version: listing.resolved.version, authority: listing.resolved.effectiveAuthority }
}

/** What it does on the picked computers: a line that is not true of each says of which it is. */
function linesOf(picked: ReadonlyArray<{ computer: ExtensionComputer; authority: EffectiveAuthority }>): AuthorityLine[] {
  const place = picked.length === 1 ? placeOf(picked[0]!.computer) : 'each of them'
  const found = new Map<string, { line: AuthorityLine; on: string[] }>()
  for (const { computer, authority } of picked) {
    for (const line of describeAuthority(authority, place)) {
      const id = `${line.key} ${line.text}`
      const same = found.get(id)
      if (!same) found.set(id, { line, on: [computer.name] })
      else {
        same.on.push(computer.name)
        // The program has another name or place on each system.
        if (line.commands) same.line = { ...same.line, commands: [...new Set([...(same.line.commands ?? []), ...line.commands])] }
      }
    }
  }
  return [...found].map(([key, { line, on }]) => ({ ...line, key, text: on.length === picked.length ? line.text : `${line.text} (only on ${on.join(', ')})` }))
}

/** What is approved: a release and what it may do. */
const releaseOf = ({ version, authority }: { version: string; authority: EffectiveAuthority }): string => JSON.stringify([version, authority])

const keyOf = ({ node }: ExtensionComputer): string => node ?? ''

/**
 * Installs an extension on the picked computers, each with the release and the access its own marketplace gives: what is
 * listed is what each is asked to approve. Closing it leaves what runs to go on.
 */
export function ExtensionInstallOnModal({ offer, preset, onClose, onInstalled, onSetUp }: {
  offer: ExtensionOffer
  /** Whether the shown computer starts ticked. */
  preset: boolean
  onClose: () => void
  /** Installed on the one picked computer. */
  onInstalled: (computer: ExtensionComputer) => void
  onSetUp: (computer: ExtensionComputer) => void
}) {
  const { computer: shown, computers } = useShownComputer()
  const [picks, setPicks] = useState<ReadonlySet<string>>(() => new Set(preset && 'authority' in fitOf(offer, shown) ? [keyOf(shown)] : []))
  /** How it went on each computer it was asked for, once Install was pressed. */
  const [results, setResults] = useState<ReadonlyMap<string, 'running' | 'done' | { failure: string }> | null>(null)
  /** What the person approved for each computer. */
  const approved = useRef(new Map<string, string>())
  const [, drawAgain] = useReducer((count: number) => count + 1, 0)
  const reachable = computers.filter(({ away }) => !away).map(keyOf).join(' ')
  useEffect(() => {
    const ends = reachable.split(' ').map((key) => {
      const store = extensionsOf(key || undefined)
      const { catalogLoaded, loadCatalog, refresh } = store.getState()
      void refresh()
      if (!catalogLoaded) void loadCatalog()
      return store.subscribe(drawAgain)
    })
    return () => { for (const end of ends) end() }
  }, [reachable])

  const rows = computers.map((computer) => ({ computer, key: keyOf(computer), fit: fitOf(offer, computer) }))
  const picked = rows.flatMap(({ computer, key, fit }) => (picks.has(key) && 'authority' in fit ? [{ computer, key, ...fit }] : []))
  const lines = linesOf(picked)
  const warned = (offer.tier === 'community' || offer.tier === 'local') && lines.some((line) => line.key.startsWith('local '))
  const running = results ? [...results.values()].includes('running') : false

  const installOn = async (computer: ExtensionComputer, fit: { version: string; authority: EffectiveAuthority }): Promise<boolean> => {
    const say = (result: 'running' | 'done' | { failure: string }) => setResults((was) => new Map(was).set(keyOf(computer), result))
    say('running')
    approved.current.set(keyOf(computer), releaseOf(fit))
    try {
      await extensionsOf(computer.node).getState().install({ source: 'registry', registryId: offer.registryId, extensionId: offer.extensionId, version: fit.version, approvedAuthority: fit.authority })
      say('done')
      return true
    } catch (cause) {
      say({ failure: extensionErrorText(cause) })
      return false
    }
  }
  const confirm = async () => {
    const [only, ...more] = picked
    const done = await Promise.all(picked.map((each) => installOn(each.computer, each)))
    if (only && more.length === 0 && done[0]) onInstalled(only.computer)
  }

  /** Asks again when what it would install or allow there is no longer what was approved. */
  const retry = (computer: ExtensionComputer, fit: { version: string; authority: EffectiveAuthority }) => {
    if (approved.current.get(keyOf(computer)) === releaseOf(fit)) return void installOn(computer, fit)
    setPicks(new Set([keyOf(computer)]))
    setResults(null)
  }

  const row = (computer: ExtensionComputer, note: string, control: React.ReactNode, tone = '') => <>
    {computer.node ? <Monitor size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />}
    <span className="extension-install-name" title={computer.name}>{computer.name}</span>
    {note && <span className={`extension-install-note${tone}`} title={note}>{note}</span>}
    {control}
  </>
  return <Modal open title={`Install ${offer.name}`} hideTitle onClose={onClose} className="extension-install-modal"
    footer={results
      ? <button type="button" className="settings-btn" data-action="close-install" title={running ? 'It goes on installing' : undefined} onClick={onClose}>{running ? 'Close' : 'Done'}</button>
      : <>
        <button type="button" className="settings-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="settings-btn" data-action="confirm-install" disabled={picked.length === 0} onClick={() => void confirm()}>{picked.length > 1 ? `Install on ${picked.length} computers` : 'Install'}</button>
      </>}>
    <div className="extension-review-head">
      <ExtensionLogo src={offer.iconDataUrl} size="lg" name={offer.name} />
      <div className="extension-review-title">
        <span className="extension-review-name">{offer.name}</span>
        <span className="extension-made-by">Made by <Maker publisher={offer.publisher} tier={offer.tier} /></span>
      </div>
    </div>
    {results ? <ul className="extension-install-on" aria-label="Result" aria-live="polite">
      {rows.flatMap(({ computer, key, fit }) => {
        const result = results.get(key)
        if (!result) return []
        const installed = installedOn(computer, offer.extensionId)
        const [note, control] = result === 'running' ? ['Installing', <Loader2 key="i" size={14} className="icon-spin" aria-hidden="true" />]
          : result === 'done' ? ['Installed', installed && missingSettingsOf(installed).length > 0 && <button key="s" type="button" className="settings-btn" data-action="set-up" onClick={() => onSetUp(computer)}>Set up</button>]
            : [result.failure, 'authority' in fit && <button key="r" type="button" className="settings-btn" data-action="retry" onClick={() => retry(computer, fit)}>Retry</button>]
        return [<li key={key} data-computer={key || 'this'}>{row(computer, note, control, typeof result === 'object' ? ' settings-status-bad' : '')}</li>]
      })}
    </ul> : <>
      {warned && <p className="extension-review-warning" role="note"><AlertTriangle size={16} aria-hidden="true" />This can run programs on the computers you pick. Only install it if you trust who made it.</p>}
      <h4 className="extension-review-new">Install on</h4>
      <ul className="extension-install-on" aria-label="Install on">
        {rows.map(({ computer, key, fit }) => {
          const can = 'authority' in fit
          return <li key={key} data-computer={key || 'this'}><label>{row(computer, can ? '' : fit.why, <Checkbox aria-label={computer.name} disabled={!can}
            checked={can ? picks.has(key) : fit.why === 'Installed'} onChange={(event) => {
              const next = new Set(picks)
              if (event.target.checked) next.add(key)
              else next.delete(key)
              setPicks(next)
            }} />)}</label></li>
        })}
      </ul>
      {rows.every(({ fit }) => 'why' in fit && !fit.checking) && <p className="settings-muted extension-review-empty">There is no other computer it can go on now.</p>}
      {picked.length > 0 && <>
        <h4 className="extension-review-new">What it does</h4>
        {lines.length === 0 ? <p className="settings-muted extension-review-empty">Asks for nothing beyond its own files.</p>
          : <ul className="extension-review-list" aria-label="What it does">{lines.map((line) => <li key={line.key}><AuthorityText line={line} /></li>)}</ul>}
      </>}
    </>}
  </Modal>
}
