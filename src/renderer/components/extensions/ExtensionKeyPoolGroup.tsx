import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type {
  ExtensionKeyPoolRow,
  ExtensionSettingContribution,
  LegacySearchMigrationOffer
} from '../../../shared/extensions/types'
import { ArrowDown, ArrowUp, Plus, RefreshCw } from '../../lib/icons'
import { extensionErrorText, keyPoolKey } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { useComputerExtensions } from './extensionComputers'

type KeyDialogMode =
  | { kind: 'add' }
  | { kind: 'replace'; row: ExtensionKeyPoolRow }
  | { kind: 'rename'; row: ExtensionKeyPoolRow }

function keyStatus(row: ExtensionKeyPoolRow): { label: string; tone?: 'ok' | 'warn' | 'bad'; detail?: string } {
  if (row.disabled) return { label: 'Disabled' }
  const { availability } = row
  if (availability.probeRequested) {
    return { label: 'Will check next search', detail: availability.reason }
  }
  switch (availability.state) {
    case 'available':
      return { label: 'Available', tone: 'ok' }
    case 'exhausted':
      return { label: 'Budget exhausted', tone: 'warn', detail: availability.reason }
    case 'rate_limited':
      return { label: 'Rate limited', tone: 'warn', detail: availability.reason }
    case 'invalid':
      return { label: 'Invalid key', tone: 'bad', detail: availability.reason }
  }
}

/**
 * Manages a `secretPool` setting (ordered named API keys) for an extension.
 * Raw secrets are never read back or rendered: rows show labels, order, and live per-profile availability only.
 */
export function ExtensionKeyPoolGroup({
  extensionId,
  extensionName,
  setting
}: {
  extensionId: string
  extensionName: string
  setting: ExtensionSettingContribution
}) {
  const slot = setting.key
  const view = useComputerExtensions((s) => s.keyPools[keyPoolKey(extensionId, slot)])
  const searchSettings = useComputerExtensions((s) => s.searchSettings)
  const loadKeyPool = useComputerExtensions((s) => s.loadKeyPool)
  const loadSearchSettings = useComputerExtensions((s) => s.loadSearchSettings)
  const addPoolKey = useComputerExtensions((s) => s.addPoolKey)
  const replacePoolKey = useComputerExtensions((s) => s.replacePoolKey)
  const updatePoolKey = useComputerExtensions((s) => s.updatePoolKey)
  const reorderPoolKeys = useComputerExtensions((s) => s.reorderPoolKeys)
  const removePoolKey = useComputerExtensions((s) => s.removePoolKey)
  const checkPoolKeyAgain = useComputerExtensions((s) => s.checkPoolKeyAgain)
  const migrateLegacySearchKey = useComputerExtensions((s) => s.migrateLegacySearchKey)

  const [dialog, setDialog] = useState<KeyDialogMode | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<ExtensionKeyPoolRow | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [migrating, setMigrating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void loadKeyPool(extensionId, slot).catch((cause) => setError(extensionErrorText(cause)))
    void loadSearchSettings().catch(() => undefined)
  }, [extensionId, slot, loadKeyPool, loadSearchSettings])

  const keys = view?.keys ?? []
  const migrationOffer: LegacySearchMigrationOffer | undefined = searchSettings?.migrationOffers.find(
    (offer) => offer.extensionId === extensionId && offer.keyPool === slot
  )

  const runRowAction = async (keyId: string, task: () => Promise<unknown>) => {
    setBusyId(keyId)
    setError(null)
    try {
      await task()
    } catch (cause) {
      setError(extensionErrorText(cause))
    } finally {
      setBusyId(null)
    }
  }

  const move = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta
    if (nextIndex < 0 || nextIndex >= keys.length) return
    const ordered = keys.map((row) => row.id)
    const [moved] = ordered.splice(index, 1)
    ordered.splice(nextIndex, 0, moved!)
    void runRowAction(moved!, () => reorderPoolKeys(extensionId, slot, ordered))
  }

  const importLegacy = async (offer: LegacySearchMigrationOffer) => {
    setMigrating(true)
    setError(null)
    try {
      await migrateLegacySearchKey({ service: offer.service, extensionId })
      await loadKeyPool(extensionId, slot)
    } catch (cause) {
      setError(extensionErrorText(cause))
    } finally {
      setMigrating(false)
    }
  }

  const addButtonProps = {
    type: 'button' as const,
    'data-action': 'add-pool-key',
    disabled: !view || busyId !== null,
    onClick: () => setDialog({ kind: 'add' })
  }

  return (
    <SettingsGroup
      title={setting.label}
      description={setting.description}
      action={
        keys.length === 0 ? (
          <button {...addButtonProps} className="settings-btn">
            Add API key
          </button>
        ) : (
          <button {...addButtonProps} className="settings-icon-btn" title="Add API key" aria-label="Add API key">
            <Plus size={14} aria-hidden="true" />
          </button>
        )
      }
    >
      {migrationOffer && (
        <SettingsRow
          data-migration-offer={migrationOffer.service}
          title={`Move saved ${migrationOffer.service === 'exa' ? 'Exa' : 'Parallel'} key here`}
          description="Copies your existing saved key into this extension, selects it for web search, and removes the old copy."
          control={
            <button
              type="button"
              className="settings-btn"
              data-action="migrate-legacy-key"
              disabled={migrating}
              onClick={() => void importLegacy(migrationOffer)}
            >
              {migrating ? 'Moving…' : 'Move key'}
            </button>
          }
        />
      )}

      {keys.length === 0 && view && !migrationOffer && (
        <p className="settings-muted extension-group-line">No API keys added yet.</p>
      )}

      {keys.map((row, index) => {
        const status = keyStatus(row)
        const busy = busyId !== null
        const canCheckAgain = !row.disabled && row.availability.state !== 'available' && !row.availability.probeRequested
        return (
          <SettingsRow
            key={row.id}
            data-key-pool-row={row.id}
            className={`extension-key-row${row.disabled ? ' is-disabled' : ''}`}
            title={
              <span className="extension-key-title">
                <span>{row.label}</span>
                <span
                  className={`extension-key-status${status.tone ? ` settings-status-${status.tone}` : ' settings-muted'}`}
                  title={status.detail ?? status.label}
                >
                  {status.label}
                </span>
              </span>
            }
            description={status.detail}
            control={
              <span className="extension-key-controls">
                {canCheckAgain && (
                  <button
                    type="button"
                    className="settings-btn"
                    data-action="check-again"
                    disabled={busy}
                    title="Try this key again on the next search"
                    onClick={() => void runRowAction(row.id, () => checkPoolKeyAgain(extensionId, slot, row.id))}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Check again</span>
                  </button>
                )}
                {keys.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="settings-icon-btn"
                      data-action="move-key-up"
                      disabled={busy || index === 0}
                      title="Move up"
                      aria-label={`Move ${row.label} up`}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="settings-icon-btn"
                      data-action="move-key-down"
                      disabled={busy || index === keys.length - 1}
                      title="Move down"
                      aria-label={`Move ${row.label} down`}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                  </>
                )}
                <RowMenu
                  label={`${row.label} actions`}
                  disabled={busy}
                  items={[
                    { label: 'Replace key', action: 'replace-key', onSelect: () => setDialog({ kind: 'replace', row }) },
                    { label: 'Rename', action: 'rename-key', onSelect: () => setDialog({ kind: 'rename', row }) },
                    {
                      label: row.disabled ? 'Enable' : 'Disable',
                      action: 'toggle-key',
                      onSelect: () => void runRowAction(row.id, () => updatePoolKey(extensionId, slot, row.id, { disabled: !row.disabled }))
                    },
                    {
                      label: 'Remove',
                      action: 'remove-key',
                      danger: true,
                      onSelect: () => setConfirmRemove(row)
                    }
                  ]}
                />
              </span>
            }
          />
        )
      })}

      {error && (
        <p className="settings-status-bad extension-group-line" role="alert">
          {error}
        </p>
      )}

      {confirmRemove && (
        <Modal
          open
          onClose={() => setConfirmRemove(null)}
          title={`Remove ${confirmRemove.label}?`}
          className="extension-key-modal"
        >
          <p className="settings-muted">
            Mousse will delete this saved API key from this profile. You will need to paste it again to restore it.
          </p>
          <div className="modal-footer">
            <button type="button" className="btn btn-ghost" onClick={() => setConfirmRemove(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              data-action="confirm-remove-key"
              disabled={busyId !== null}
              onClick={() => {
                const target = confirmRemove
                setConfirmRemove(null)
                void runRowAction(target.id, () => removePoolKey(extensionId, slot, target.id))
              }}
            >
              Remove key
            </button>
          </div>
        </Modal>
      )}

      {dialog && (
        <KeyPoolDialog
          extensionName={extensionName}
          mode={dialog}
          onClose={() => setDialog(null)}
          onSubmit={async ({ label, secret }) => {
            if (dialog.kind === 'add') {
              await addPoolKey(extensionId, slot, { label, secret })
            } else if (dialog.kind === 'replace') {
              await replacePoolKey(extensionId, slot, dialog.row.id, { secret, label })
            } else {
              await updatePoolKey(extensionId, slot, dialog.row.id, { label })
            }
          }}
        />
      )}
    </SettingsGroup>
  )
}

function KeyPoolDialog({
  extensionName,
  mode,
  onClose,
  onSubmit
}: {
  extensionName: string
  mode: KeyDialogMode
  onClose: () => void
  onSubmit: (values: { label: string; secret: string }) => Promise<void>
}) {
  const formId = useId()
  const labelId = useId()
  const secretId = useId()
  const secretRef = useRef<HTMLInputElement>(null)
  const [label, setLabel] = useState(mode.kind === 'add' ? '' : mode.row.label)
  const [hasSecret, setHasSecret] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const clearSecretInput = () => {
    if (secretRef.current) secretRef.current.value = ''
    setHasSecret(false)
  }

  useEffect(() => {
    const input = secretRef.current
    return () => {
      if (input) input.value = ''
    }
  }, [])

  const needsSecret = mode.kind !== 'rename'
  const title =
    mode.kind === 'add'
      ? `Add ${extensionName} API key`
      : mode.kind === 'replace'
        ? `Replace ${mode.row.label}`
        : `Rename ${mode.row.label}`

  const canSave = !saving && label.trim().length > 0 && (!needsSecret || hasSecret)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSave) return
    const secretValue = needsSecret ? (secretRef.current?.value.trim() ?? '') : ''
    if (needsSecret && !secretValue) {
      setHasSecret(false)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({ label: label.trim(), secret: secretValue })
      clearSecretInput()
      onClose()
    } catch (cause) {
      clearSecretInput()
      setError(extensionErrorText(cause))
      setSaving(false)
    }
  }

  const handleClose = () => {
    clearSecretInput()
    onClose()
  }

  return (
    <Modal open onClose={handleClose} title={title} className="extension-key-modal">
      <form id={formId} className="extension-account-form" onSubmit={(event) => void submit(event)}>
        <label htmlFor={labelId} className="extension-account-label">
          <span>Name</span>
        </label>
        <input
          id={labelId}
          type="text"
          className="provider-login-input"
          placeholder="Personal, Work…"
          maxLength={80}
          autoFocus
          value={label}
          disabled={saving}
          onChange={(event) => setLabel(event.target.value)}
        />
        {needsSecret && (
          <>
            <label htmlFor={secretId} className="extension-account-label">
              <span>API key</span>
            </label>
            <input
              ref={secretRef}
              id={secretId}
              type="password"
              className="provider-login-input"
              placeholder={mode.kind === 'replace' ? 'New API key' : 'API key'}
              autoComplete="off"
              defaultValue=""
              disabled={saving}
              onInput={(event) => setHasSecret(event.currentTarget.value.trim().length > 0)}
            />
          </>
        )}
        {error && (
          <p className="settings-status-bad" role="alert">
            {error}
          </p>
        )}
        <div className="modal-footer">
          <button type="submit" className="btn btn-primary" disabled={!canSave}>
            {saving ? 'Saving…' : mode.kind === 'add' ? 'Add key' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
