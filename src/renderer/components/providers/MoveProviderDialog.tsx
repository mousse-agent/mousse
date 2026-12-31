import { useEffect, useState } from 'react'
import type { InstanceSnapshot } from '../../../shared/harness/status'
import { acceptsMove, foldedInto, foldedTarget, type MoveResult } from '../../../shared/harness/move'
import { piProviderIdOf } from '../../../shared/providerInstances'
import { applySnapshot } from '../../lib/providerSnapshots'
import { Modal } from '../ui/Modal'
import { Checkbox } from '../ui/Tick'
import { SettingsRow } from '../settings/SettingsRow'
import { useAsyncAction } from './parts'
import { DRIVER_INFO } from './providerView'

/** Where a move goes: an existing entry, or a new one of the target kind (`null`). */
export type MoveTarget = string | null

/** What the dialog can do for the entry it moves to. */
export interface MoveHandlers {
  onMove: (to: MoveTarget, options: { copyKey: boolean }) => Promise<MoveResult>
}

/** The agent entries a model API entry can move to; empty when it moves nowhere. */
export function moveTargets(snapshot: InstanceSnapshot, snapshots: readonly InstanceSnapshot[]): InstanceSnapshot[] {
  const providerId = piProviderIdOf(snapshot.instanceId)
  const agent = foldedInto(providerId)
  if (!agent || snapshot.config?.movedTo) return []
  return snapshots.filter((entry) => entry.driver === agent && acceptsMove(providerId, entry.config))
}

export function MoveDialogHost({
  snapshot,
  snapshots,
  onMoved,
  onClose
}: {
  snapshot: InstanceSnapshot
  snapshots: readonly InstanceSnapshot[]
  /** Called once the entry moved (the page reloads what it shows). */
  onMoved?: () => Promise<void> | void
  onClose: () => void
}) {
  const agent = foldedInto(piProviderIdOf(snapshot.instanceId))
  if (!agent) return null
  const { instances } = window.mousse.providers
  return (
    <MoveProviderDialog
      snapshot={snapshot}
      targets={moveTargets(snapshot, snapshots)}
      agentLabel={DRIVER_INFO[agent].label}
      onMove={async (to, options) => {
        const toInstanceId = to ?? (await addMoveTarget(snapshot))
        const result = await instances.move(snapshot.instanceId, toInstanceId, options)
        await onMoved?.()
        return result
      }}
      onClose={onClose}
    />
  )
}

/** Adds the entry a model API moves to when none exists (`FOLDED_TARGETS`), or reuses one already there. */
async function addMoveTarget(snapshot: InstanceSnapshot): Promise<string> {
  const { instances } = window.mousse.providers
  const providerId = piProviderIdOf(snapshot.instanceId)
  const driver = foldedInto(providerId)
  const target = foldedTarget(providerId)
  if (!driver || !target) throw new Error(`${snapshot.displayName} has nowhere to move to.`)
  const existing = moveTargets(snapshot, await window.mousse.providers.snapshots({ kind: 'device' }))[0]
  if (existing) return existing.instanceId
  const added = await instances.add({ driver, config: { displayName: target.displayName, home: 'private', loginMethod: target.loginMethod }, slug: target.slug })
  applySnapshot(added)
  return added.instanceId
}

/** The move action on an Anthropic API entry. */
export function MoveNotice({
  snapshot,
  snapshots,
  onMoved
}: {
  snapshot: InstanceSnapshot
  snapshots: readonly InstanceSnapshot[]
  onMoved?: () => Promise<void> | void
}) {
  const [open, setOpen] = useState(false)
  const agent = foldedInto(piProviderIdOf(snapshot.instanceId))
  if (!agent) return null
  const label = DRIVER_INFO[agent].label
  const kind = foldedTarget(piProviderIdOf(snapshot.instanceId))
  const movedTo = snapshot.config?.movedTo
  const shown = movedTo ? (
    <SettingsRow
      title="Moved"
      description={`This entry moved to ${snapshots.find((entry) => entry.instanceId === movedTo)?.displayName ?? kind?.displayName ?? label} and is off. Remove it when you no longer need it.`}
    />
  ) : (
    <SettingsRow
      title={`Runs as ${label} now`}
      description={
        kind
          ? `${snapshot.displayName} now runs through ${label}, on your API key. Move it to ${kind.displayName} when you are ready.`
          : `${snapshot.displayName} now runs as an agent with your account.`
      }
      control={
        <button type="button" className="settings-btn" onClick={() => setOpen(true)}>
          Move…
        </button>
      }
    />
  )
  // The dialog stays up after the move (it lists what changed), though the entry now reads as moved.
  return (
    <>
      {shown}
      {open && <MoveDialogHost snapshot={snapshot} snapshots={snapshots} onMoved={onMoved} onClose={() => setOpen(false)} />}
    </>
  )
}

export function MoveProviderDialog({
  snapshot,
  targets,
  agentLabel,
  onMove,
  onClose
}: {
  snapshot: InstanceSnapshot
  targets: readonly InstanceSnapshot[]
  agentLabel: string
  onClose: () => void
} & MoveHandlers) {
  const kind = foldedTarget(piProviderIdOf(snapshot.instanceId))
  // With a target kind, a move can always go somewhere: a new entry of that kind when none exists.
  const [target, setTarget] = useState<MoveTarget | ''>(targets[0]?.instanceId ?? (kind ? null : ''))
  // A try that added the entry and then failed (its key copy) leaves it listed: the retry moves there.
  useEffect(() => {
    if (target === null && targets[0]) setTarget(targets[0].instanceId)
  }, [target, targets])
  // Copied only when the user leaves it ticked; the target kind says whether it starts ticked.
  const [copyKey, setCopyKey] = useState(kind?.copyKey ?? false)
  const hasKey = snapshot.auth.state === 'signed_in' && snapshot.auth.methodLabel === 'API key'
  const [result, setResult] = useState<MoveResult | null>(null)
  const { busy, error, run } = useAsyncAction()
  const chosen = targets.find((entry) => entry.instanceId === target)
  // The key is offered only to a target that can take one (a new entry of the target kind can).
  const offerKey = hasKey && (chosen ? chosen.auth.canTakeKey === true : target === null && Boolean(kind))
  const copying = offerKey && copyKey
  const destination = kind?.displayName ?? agentLabel
  const footer = result ? (
    <button type="button" className="btn btn-primary" onClick={onClose}>
      Done
    </button>
  ) : (
    <>
      <button type="button" className="btn" disabled={busy !== null} onClick={onClose}>
        Cancel
      </button>
      <button
        type="button"
        className="btn btn-primary"
        disabled={busy !== null || target === ''}
        onClick={() => void run('move', async () => setResult(await onMove(target === '' ? null : target, { copyKey: copying })))}
      >
        {busy ? 'Moving…' : 'Move'}
      </button>
    </>
  )
  return (
    <Modal open title={`Move ${snapshot.displayName}`} onClose={onClose} footer={footer}>
      {result ? (
        <div className="prov-wizard-panel">
          <p>
            {snapshot.displayName} is off now. Chats that used it continue on the agent with their history.
          </p>
          {result.rewritten.length > 0 ? (
            <>
              <p>These defaults now use the agent:</p>
              <ul>
                {result.rewritten.map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
              </ul>
            </>
          ) : (
            <p>No default used it.</p>
          )}
        </div>
      ) : targets.length === 0 && !kind ? (
        <p className="settings-muted">Add {agentLabel} first, then move this entry to it.</p>
      ) : (
        <div className="prov-wizard-panel">
          {error && <p className="prov-error">{error}</p>}
          <p>
            Mousse turns {snapshot.displayName} off (it is not deleted{kind ? ', and its saved key stays' : ''}) and moves the defaults that use it. Chats that
            used it continue on {agentLabel} with their history.
          </p>
          {kind && (
            <p>
              {destination} runs {agentLabel} on an API key, in a home of its own: your own {agentLabel} setup is not changed. Pinned models keep the same
              model where {agentLabel} has it, else its model of the same family, else its default.
            </p>
          )}
          <div role="radiogroup" aria-label="Move to" className="prov-choice-grid">
            {targets.map((entry) => (
              <button
                key={entry.instanceId}
                type="button"
                role="radio"
                aria-checked={entry.instanceId === target}
                className={`prov-choice${entry.instanceId === target ? ' is-checked' : ''}`}
                onClick={() => setTarget(entry.instanceId)}
              >
                <span className="prov-registry-text">
                  <span className="prov-choice-label">{entry.displayName}</span>
                </span>
              </button>
            ))}
            {kind && targets.length === 0 && (
              <button type="button" role="radio" aria-checked={target === null} className={`prov-choice${target === null ? ' is-checked' : ''}`} onClick={() => setTarget(null)}>
                <span className="prov-choice-label">{kind.displayName} (new)</span>
              </button>
            )}
          </div>
          {offerKey ? (
            <label className="prov-check-row">
              <Checkbox checked={copyKey} onChange={(event) => setCopyKey(event.target.checked)} />
              <span>{kind ? 'Copy my API key' : `Use the same API key for ${agentLabel}`}</span>
            </label>
          ) : (
            <p className="settings-muted">Sign in to {destination} on its entry after the move.</p>
          )}
        </div>
      )}
    </Modal>
  )
}
