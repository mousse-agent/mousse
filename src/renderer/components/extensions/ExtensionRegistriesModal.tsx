import { useState } from 'react'
import { Plus } from '../../lib/icons'
import { extensionErrorText } from '../../stores/extensionsStore'
import { RemoveButton } from '../settings/IconButtons'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { useComputerExtensions } from './extensionComputers'

interface Draft {
  name: string
  catalogUrl: string
  signatureUrl: string
  keyId: string
  publicKey: string
}

const EMPTY: Draft = { name: '', catalogUrl: '', signatureUrl: '', keyId: '', publicKey: '' }

/** Where the marketplace lists from: the built-in Mousse source and any signed sources the person added. */
export function ExtensionRegistriesModal({ onClose }: { onClose: () => void }) {
  const registries = useComputerExtensions((s) => s.registries)
  const addRegistry = useComputerExtensions((s) => s.addRegistry)
  const removeRegistry = useComputerExtensions((s) => s.removeRegistry)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The source was added, but its first sync failed: it stays, and Check for updates tries again. */
  const [syncWarning, setSyncWarning] = useState<string | null>(null)
  const field = (key: keyof Draft) => ({
    value: draft[key],
    onChange: (event: { target: { value: string } }) => setDraft((current) => ({ ...current, [key]: event.target.value }))
  })
  const ready = draft.name.trim() && draft.catalogUrl.trim() && draft.keyId.trim() && draft.publicKey.trim()

  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setSyncWarning(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setBusy(false) }
  }
  const save = () => run(async () => {
    const { syncError } = await addRegistry({
      name: draft.name.trim(),
      catalogUrl: draft.catalogUrl.trim(),
      ...(draft.signatureUrl.trim() ? { signatureUrl: draft.signatureUrl.trim() } : {}),
      publicKeys: { [draft.keyId.trim()]: draft.publicKey.trim() }
    })
    setDraft(EMPTY)
    setAdding(false)
    if (syncError) setSyncWarning(`Added, but its catalog could not be read: ${syncError}`)
  })

  return <Modal open title="Extension sources" onClose={onClose} closeDisabled={busy} className="extension-registries-modal">
    <SettingsGroup>
      {registries.map((registry) => <SettingsRow key={registry.id} data-registry-id={registry.id}
        title={registry.name}
        description={<span className="extension-line" title={registry.catalogUrl}>{registry.official ? 'Built in' : registry.catalogUrl}</span>}
        control={registry.official ? undefined : <RemoveButton label={`Remove ${registry.name}`} disabled={busy} onRemove={() => void run(() => removeRegistry(registry.id))} />}
      />)}
    </SettingsGroup>
    {adding ? <form className="extension-registry-form" onSubmit={(event) => { event.preventDefault(); if (ready) void save() }}>
      <label>Name<input className="settings-input" autoFocus {...field('name')} /></label>
      <label>Catalog URL<input className="settings-input" type="url" placeholder="https://…/registry.json" {...field('catalogUrl')} /></label>
      <label>Signature URL<input className="settings-input" type="url" placeholder="Next to the catalog" {...field('signatureUrl')} /></label>
      <label>Key ID<input className="settings-input" {...field('keyId')} /></label>
      <label>Public key (Ed25519, PEM)<textarea className="settings-input extension-registry-key" rows={4} spellCheck={false} placeholder="-----BEGIN PUBLIC KEY-----" {...field('publicKey')} /></label>
      <div className="extension-registry-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={() => { setAdding(false); setDraft(EMPTY) }}>Cancel</button>
        <button type="submit" className="settings-btn" disabled={busy || !ready}>Add source</button>
      </div>
    </form> : <button type="button" className="settings-btn extension-registry-add" onClick={() => setAdding(true)}><Plus size={14} />Add source</button>}
    {error && <p className="settings-status-bad" role="alert">{error}</p>}
    {syncWarning && <p className="settings-status-warn" role="status">{syncWarning}</p>}
  </Modal>
}
