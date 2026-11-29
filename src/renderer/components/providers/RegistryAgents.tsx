import { useContext, useEffect, useState, type ReactNode } from 'react'
import type { InstanceSnapshot } from '../../../shared/harness/status'
import type { RegistryAgentView, RemoveInstallResult } from '../../../shared/harness/types'
import { ProviderIcon, registerProviderIcons } from '../../lib/providerIcons'
import { ProvidersComputerContext, providersApi } from '../../lib/providersComputer'
import { showToast } from '../ui/Toast'
import { SettingsRow } from '../settings/SettingsRow'
import type { InstanceActions } from './CliSections'
import { errorText, useAsyncAction } from './parts'
import {
  UNVERIFIED_NOTE,
  checksumLabel,
  formatArgs,
  formatMegabytes,
  formatVersion,
  needsConsent,
  registryAgentMeta,
  registrySourceLabel,
  registrySourceOf,
  registryUpdateOf,
  usedByLabel
} from './providerView'

/**
 * ACP agents Mousse installs from the registry: the Add dialog's searchable list, each row with its
 * own Add, and the editor's source, update and downloaded files rows. Each agent shows its
 * own logo: the one Mousse ships for known brands, else the registry's icon as the daemon cleaned
 * and cached it (a `data:` URL). The renderer never loads an icon from the registry itself.
 */

const SEARCH_DEBOUNCE_MS = 250
/** While icons are still arriving, the list asks again this often, at most `ICON_ROUNDS` times. */
const ICON_RECHECK_MS = 800
const ICON_ROUNDS = 12

/**
 * The registry's agents for `query`, debounced; a failed load keeps its error until retried. The
 * search answers with the icons already cached; while some are still on their way, it is asked
 * again until they arrive, and every icon found is registered so the agent shows it everywhere.
 */
function useRegistrySearch(query: string) {
  const { node } = useContext(ProvidersComputerContext)
  const [agents, setAgents] = useState<RegistryAgentView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const search = (round: number) => {
      providersApi(node).registry.search(query.trim()).then(
        (found) => {
          if (cancelled) return
          registerProviderIcons(found)
          setAgents(found)
          setError(null)
          if (round < ICON_ROUNDS && found.some((agent) => agent.iconPending)) timer = setTimeout(() => search(round + 1), ICON_RECHECK_MS)
        },
        (failure: unknown) => {
          // A later round that fails keeps the list already shown.
          if (cancelled || round > 0) return
          setAgents(null)
          setError(errorText(failure))
        }
      )
    }
    timer = setTimeout(() => search(0), SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, attempt, node])
  const retry = () => {
    setError(null)
    setAttempt((value) => value + 1)
  }
  return { agents, error, retry }
}

/** The Add dialog's last step: search the registry, then Add an agent from its row. */
export function RegistryAgentList({
  query,
  onQuery,
  busyId,
  disabled,
  error,
  onAdd
}: {
  query: string
  onQuery: (query: string) => void
  /** The agent being added, its row says so. */
  busyId: string | null
  disabled: boolean
  /** Why adding `busyId`'s agent (or the last one tried) failed. */
  error: { agentId: string; message: string } | null
  onAdd: (agent: RegistryAgentView) => void
}) {
  const { agents, error: loadError, retry } = useRegistrySearch(query)
  return (
    <>
      <input
        className="settings-input prov-wizard-search"
        value={query}
        autoFocus
        placeholder="Search ACP agents"
        aria-label="Search ACP agents"
        spellCheck={false}
        onChange={(event) => onQuery(event.target.value)}
      />
      {loadError ? (
        <div className="prov-load-error">
          <p className="prov-error">The ACP registry isn&apos;t available: {loadError}</p>
          <button type="button" className="settings-btn" onClick={retry}>
            Try again
          </button>
        </div>
      ) : agents === null ? (
        <p className="settings-muted prov-empty">Loading the ACP registry…</p>
      ) : agents.length === 0 ? (
        <p className="settings-muted prov-empty">{query.trim() ? 'No matches' : 'The registry lists no agents for this computer'}</p>
      ) : (
        <RegistryAgentRows agents={agents} busyId={busyId} disabled={disabled} error={error} onAdd={onAdd} />
      )}
    </>
  )
}

/**
 * Everything the registry says about an agent, for its row's tooltip: what it is and who made it,
 * what Mousse downloads, and what it starts with.
 */
export function registryAgentDetails(agent: RegistryAgentView): string {
  const env = Object.entries(agent.env)
  return [
    agent.description,
    agent.authors.length ? `By ${agent.authors.join(', ')}` : '',
    agent.distribution === 'binary' ? `Download: ${agent.artifactUrl ?? 'Unknown'}` : `npm package: ${agent.package ?? 'Unknown'}`,
    `Arguments: ${agent.args.length ? formatArgs(agent.args) : 'None'}`,
    `Variables: ${env.length ? env.map(([name, value]) => `${name}=${value}`).join(' ') : 'None'}`
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * One row per agent: its logo, name and version, then licence, how it is fetched and the checksum
 * label, with the rest in its tooltip, and Add on the right. Add installs it at once; a download
 * without a checksum first asks for its own yes in the row.
 */
export function RegistryAgentRows({
  agents,
  busyId,
  disabled,
  error,
  onAdd
}: {
  agents: readonly RegistryAgentView[]
  busyId: string | null
  disabled: boolean
  error: { agentId: string; message: string } | null
  onAdd: (agent: RegistryAgentView) => void
}) {
  const [confirming, setConfirming] = useState<string | null>(null)
  const [accepted, setAccepted] = useState(false)
  return (
    <div className="prov-registry-list" role="list" aria-label="ACP agents">
      {agents.map((agent) => {
        const consent = needsConsent(agent)
        const asking = consent && confirming === agent.id
        const busy = busyId === agent.id
        const failed = error?.agentId === agent.id ? error.message : null
        const add = () => {
          if (!consent) return onAdd(agent)
          setAccepted(false)
          setConfirming(agent.id)
        }
        return (
          <div
            key={agent.id}
            role="listitem"
            aria-label={agent.name}
            className={`prov-registry-row${agent.unsupported ? ' is-disabled' : ''}`}
            title={registryAgentDetails(agent)}
          >
            <div className="prov-registry-main">
              <ProviderIcon providerId={agent.id} icon={agent} size={16} />
              <span className="prov-registry-text">
                <span className="prov-registry-title">
                  <span className="prov-choice-label">{agent.name}</span>
                  <code className="prov-version">{formatVersion(agent.version) ?? agent.version}</code>
                </span>
                <span className="prov-registry-meta">{registryAgentMeta(agent)}</span>
                {agent.unsupported && <span className="prov-registry-meta">{agent.unsupported}</span>}
                {failed && <span className="prov-error">{failed}</span>}
              </span>
              {!agent.unsupported && !asking && (
                <button type="button" className="settings-btn" disabled={disabled} aria-label={`Add ${agent.name}`} onClick={add}>
                  {busy ? 'Adding…' : 'Add'}
                </button>
              )}
            </div>
            {asking && (
              <span className="prov-confirm">
                <span className="prov-warning-text">{UNVERIFIED_NOTE}</span>
                <span className="prov-confirm-actions">
                  <ConsentCheck checked={accepted} disabled={disabled} label="Install without a checksum" onChange={setAccepted} />
                  <button type="button" className="settings-btn" disabled={disabled} onClick={() => setConfirming(null)}>
                    Cancel
                  </button>
                  <button type="button" className="settings-btn" disabled={disabled || !accepted} onClick={() => onAdd(agent)}>
                    {busy ? 'Adding…' : 'Add and install'}
                  </button>
                </span>
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** A yes the user gives before Mousse installs a download it cannot verify. */
function ConsentCheck({ checked, disabled, label, onChange }: { checked: boolean; disabled?: boolean; label: string; onChange: (checked: boolean) => void }) {
  return (
    <label className="prov-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  )
}

/**
 * The editor's Source row of a registry entry: the agent and version, the checksum label and any
 * advisory. When the registry lists another version, "Update to vX" (with its own yes when that
 * download has no checksum) records it and installs it.
 */
export function RegistrySourceRow({
  snapshot,
  source,
  actions
}: {
  snapshot: InstanceSnapshot
  source: { agentId: string; version: string }
  actions: Pick<InstanceActions, 'configure' | 'install'>
}) {
  const [update, setUpdate] = useState<RegistryAgentView | undefined>()
  const [confirming, setConfirming] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const { busy, error, run } = useAsyncAction()
  const { agentId, version } = source
  const { node } = useContext(ProvidersComputerContext)
  useEffect(() => {
    let cancelled = false
    setUpdate(undefined)
    setConfirming(false)
    // A failed lookup only means no update is offered; the entry itself is fine.
    providersApi(node)
      .registry.search(agentId)
      .then((agents) => {
        if (!cancelled) setUpdate(registryUpdateOf({ agentId, version }, agents))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [agentId, version, node])

  const installing = snapshot.install.state === 'installing'
  const target = update ? (formatVersion(update.version) ?? update.version) : undefined
  const apply = () => {
    const next = update ? registrySourceOf(update) : undefined
    if (!next) return
    void run('update', async () => {
      await actions.configure({ source: next })
      await actions.install()
      setConfirming(false)
    })
  }
  const { checksum, advisory } = snapshot.install
  const description: ReactNode = (
    <span className="prov-source">
      <span>{[registrySourceLabel(source), checksum ? checksumLabel(checksum) : undefined].filter(Boolean).join(' · ')}</span>
      {advisory && <span className="prov-warning-text">{advisory}</span>}
      {error && <span className="prov-error">{error}</span>}
    </span>
  )
  return (
    <SettingsRow
      title="Source"
      description={description}
      control={
        update &&
        !confirming && (
          <button
            type="button"
            className="settings-btn"
            disabled={busy !== null || installing}
            onClick={() => (needsConsent(update) ? setConfirming(true) : apply())}
          >
            {busy === 'update' ? 'Updating…' : `Update to ${target}`}
          </button>
        )
      }
    >
      {update && confirming && (
        <span className="prov-confirm">
          <span className="prov-warning-text">
            {target} has no registry checksum. {UNVERIFIED_NOTE}
          </span>
          <span className="prov-confirm-actions">
            <ConsentCheck checked={accepted} disabled={busy !== null} label="Install without a checksum" onChange={setAccepted} />
            <button type="button" className="settings-btn" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="button" className="settings-btn" disabled={busy !== null || !accepted || installing} onClick={apply}>
              {busy === 'update' ? 'Updating…' : `Update to ${target}`}
            </button>
          </span>
        </span>
      )}
    </SettingsRow>
  )
}

/**
 * "Delete downloaded files (N MB)" deletes them in one click. When other entries (in any profile) use
 * the same files, they are deleted anyway and a toast names the profiles whose entries need reinstalling.
 */
export function DownloadedFilesRow({
  snapshot,
  bytes,
  onRemoveInstall
}: {
  snapshot: InstanceSnapshot
  bytes: number
  onRemoveInstall: (force: boolean) => Promise<RemoveInstallResult>
}) {
  const { busy, error, run } = useAsyncAction()
  const size = formatMegabytes(bytes)
  const remove = () =>
    void run('delete', async () => {
      const result = await onRemoveInstall(false)
      if (result.removed) return
      await onRemoveInstall(true)
      showToast({ message: `Reinstall ${snapshot.displayName} in ${result.usedBy.map(usedByLabel).join(', ')}` })
    })
  return (
    <SettingsRow
      title="Downloaded files"
      description={error ? <span className="prov-error">{error}</span> : `${size} on this computer. Install downloads them again.`}
      control={
        <button type="button" className="settings-btn" disabled={busy !== null || snapshot.install.state === 'installing'} onClick={remove}>
          {busy === 'delete' ? 'Deleting…' : `Delete downloaded files (${size})`}
        </button>
      }
    />
  )
}

export interface RemoveOptions {
  /** Delete the files Mousse downloaded for the entry before removing it. */
  deleteFiles: boolean
}
