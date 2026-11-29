import { useEffect, useReducer } from 'react'
import type { ModelRouteOffer } from '../../../shared/harness/modelRoute'
import type { InstanceSnapshot } from '../../../shared/harness/status'
import { providersApi, useProvidersComputer } from '../../lib/providersComputer'
import { SettingsRow } from '../settings/SettingsRow'
import { routeRowsTransition } from './modelRouteState'

/**
 * A Codex entry's model provider (docs/plans/codex-own-provider.md), in its Setup group. Nothing
 * shows while it runs on ChatGPT and config.toml selects nothing else. When config.toml selects a
 * provider with its own key, a row offers it ("Use it"); once agreed, a row names what the entry
 * bills and switches back to ChatGPT. The key is only ever masked, and another computer's entry
 * shows none of it: that computer reads its own file and answers a summary.
 */

/** "api.example.com · key •••• 1a2b · billed to that key" */
export function routeDescription(route: { host: string; keyMasked?: string }): string {
  return [route.host, route.keyMasked ? `key ${route.keyMasked}` : undefined, 'billed to that key'].filter(Boolean).join(' · ')
}

function OfferRow({ offer, file, busy, failure, onUse }: { offer: ModelRouteOffer; file?: string; busy: boolean; failure?: React.ReactNode; onUse: () => void }) {
  return (
    <SettingsRow
      title={<span title={file}>{`${offer.name} in config.toml`}</span>}
      description={failure ?? routeDescription(offer)}
      control={
        <button type="button" className="settings-btn" disabled={busy} onClick={onUse}>
          Use it
        </button>
      }
    />
  )
}

/** Keyed by computer and entry: rows of another entry, or of the same id on another computer, start from a fresh read. */
export function ModelRouteRows({ snapshot }: { snapshot: InstanceSnapshot }) {
  const { node } = useProvidersComputer()
  if (!snapshot.canRouteModels) return null
  return <RouteRows key={`${node ?? ''}|${snapshot.instanceId}`} snapshot={snapshot} node={node} />
}

function RouteRows({ snapshot, node }: { snapshot: InstanceSnapshot; node: string | undefined }) {
  const [state, dispatch] = useReducer(routeRowsTransition, { kind: 'reading' })
  const { instanceId } = snapshot
  // The file the entry reads on its computer, named in the tooltip.
  const file = snapshot.settingsFile?.path
  // Read again whenever the entry was checked: the file may have changed with its sign-in.
  const checkedAt = snapshot.checkedAt
  useEffect(() => {
    let cancelled = false
    providersApi(node).instances.modelRoute(instanceId).then(
      (view) => { if (!cancelled) dispatch({ kind: 'read', view }) },
      (error: unknown) => { if (!cancelled) dispatch({ kind: 'readFailed', error }) }
    )
    return () => { cancelled = true }
  }, [node, instanceId, checkedAt])

  // Another computer too old to read its own route for this one says so, by name.
  if (state.kind === 'outdated') return <SettingsRow title="Model provider" description={<span className="prov-error">{`Update Mousse on ${state.computer} to see it here.`}</span>} />
  if (state.kind === 'unreadable') return <SettingsRow title="Model provider" description={<span className="prov-error">{state.message}</span>} />
  if (state.kind === 'reading') return null
  const { view, agreement } = state
  const busy = agreement.kind === 'agreeing'
  const choose = (route: { table: string; baseUrl: string } | null) => {
    if (busy) return
    dispatch({ kind: 'agree', to: route ? 'offer' : 'chatgpt' })
    providersApi(node).instances.setModelRoute({ instanceId, route }).then(
      (next) => dispatch({ kind: 'agreed', view: next }),
      (error: unknown) => dispatch({ kind: 'agreeFailed', error })
    )
  }
  const failure = agreement.kind === 'refused' ? <span className="prov-error">{agreement.message}</span> : undefined

  if (view.kind === 'chatgpt') {
    if (view.offer) {
      const offer = view.offer
      return <OfferRow offer={offer} file={file} busy={busy} failure={failure} onUse={() => choose({ table: offer.table, baseUrl: offer.baseUrl })} />
    }
    if (view.problem) return <SettingsRow title="Model provider in config.toml" description={<span className="prov-warning-text">{view.problem}</span>} />
    return null
  }

  const offer = view.offer
  return (
    <>
      <SettingsRow
        title={`Runs on ${view.name ?? view.table}`}
        description={failure ?? (view.problem ? <span className="prov-error">{view.problem}</span> : routeDescription(view))}
        control={
          <button type="button" className="settings-btn" disabled={busy} onClick={() => choose(null)}>
            Use ChatGPT
          </button>
        }
      />
      {offer && <OfferRow offer={offer} file={file} busy={busy} onUse={() => choose({ table: offer.table, baseUrl: offer.baseUrl })} />}
    </>
  )
}
