import { useEffect, useId, useState } from 'react'
import type { ExtensionAccountsSpec, ExtensionSettingContribution, ExtensionSummary, ExtensionThreadPolicy } from '../../../shared/extensions/types'
import { AlertTriangle, ArrowLeft, Bot, MessageSquare, RotateCcw, Settings, Shield } from '../../lib/icons'
import { extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { ConfirmRemoveButton } from '../settings/IconButtons'
import { SecretRow } from '../settings/SecretRow'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { Checkbox } from '../ui/Tick'
import { ExtensionAccountsGroup } from './ExtensionAccountsGroup'
import { ExtensionInstallModal } from './ExtensionInstallModal'
import { ExtensionScreenshotStrip } from './ExtensionScreenshots'
import { describeAuthority, describeContributions, ExtensionLogo, statusLabel, TrustBadge } from './extensionUi'

const THREAD_POLICY_OPTIONS: Array<{ value: ExtensionThreadPolicy; label: string }> = [
  { value: 'all', label: 'All threads' },
  { value: 'project-only', label: 'Per project only' },
  { value: 'off', label: 'Off' }
]

/** One installed extension: what it is, where it is on, its settings and what it may do. */
export function ExtensionDetailView({ summary, onBack }: { summary: ExtensionSummary; onBack: () => void }) {
  const { record } = summary
  const extensionId = record.extensionId
  const update = useExtensionsStore((s) => s.update)
  const rollback = useExtensionsStore((s) => s.rollback)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const status = statusLabel(record.status)

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setBusy(false) }
  }

  const allSettings = record.manifest.contributes?.settings ?? []
  const accountSettings = allSettings.filter((setting): setting is ExtensionSettingContribution & { accounts: ExtensionAccountsSpec } => setting.kind === 'accounts' && Boolean(setting.accounts))
  const settingsSpec = allSettings.filter((setting) => setting.kind !== 'accounts')
  const permissions = [...describeAuthority(record.approvedAuthority), ...describeContributions(record.manifest)]
  const canUpdate = record.source.kind === 'registry' && Boolean(summary.availableUpdate) && record.status !== 'revoked' && record.status !== 'update-pending-approval'

  return <div className="extension-detail" data-extension-detail={extensionId}>
    <button type="button" className="settings-btn extension-back" onClick={onBack}><ArrowLeft size={14} />Extensions</button>
    <header className="extension-detail-head">
      <ExtensionLogo src={summary.iconDataUrl} size="lg" name={record.manifest.name} />
      <div className="extension-detail-title">
        <h2 className="settings-page-title">{record.manifest.name}</h2>
        <span className="extension-detail-meta">
          <span className="extension-publisher">{record.manifest.publisher} <TrustBadge tier={record.trustTier} /></span> · {record.version}
          {status && <span className={`settings-status-${status.tone} extension-status`} title={record.failure?.message ?? record.revocation?.reason}> · {status.text}</span>}
        </span>
      </div>
      <div className="extension-detail-actions">
        {record.status === 'update-pending-approval' && record.pendingUpdate && <button type="button" className="settings-btn" data-action="review-update" disabled={busy} onClick={() => setReviewing(true)}>Review update</button>}
        {canUpdate && <button type="button" className="settings-btn" data-action="update" disabled={busy}
          onClick={() => void run(() => update({ extensionId, expectedGeneration: record.generation }))}>Update to {summary.availableUpdate!.version}</button>}
        {record.rollback && <button type="button" className="settings-icon-btn" data-action="rollback" disabled={busy} title={`Go back to ${record.rollback.version}`} aria-label={`Go back to ${record.rollback.version}`}
          onClick={() => void run(() => rollback({ extensionId, expectedGeneration: record.generation }))}><RotateCcw size={14} /></button>}
        <button type="button" className="settings-btn danger" data-action="uninstall" disabled={busy} onClick={() => setUninstalling(true)}>Uninstall</button>
      </div>
    </header>
    {record.manifest.description && <p className="extension-detail-desc">{record.manifest.description}</p>}
    <ExtensionScreenshotStrip
      extensionId={extensionId}
      name={record.manifest.name}
      expectedCount={summary.screenshotCount ?? record.manifest.screenshots?.length ?? 0}
      flush
    />
    {error && <p className="settings-status-bad" role="alert">{error}</p>}

    {accountSettings.map((setting) => <ExtensionAccountsGroup key={setting.key} extensionId={extensionId} extensionName={record.manifest.name} setting={setting} />)}
    <ConnectionsGroup extensionId={extensionId} />
    {settingsSpec.length > 0 && <SettingsSection extensionId={extensionId} spec={settingsSpec} />}
    {permissions.length > 0 && <SettingsGroup title="Permissions" icon={Shield}>
      {permissions.map((line) => <SettingsRow key={line.key} data-authority={line.key}
        title={<span className={line.tone === 'danger' ? 'settings-status-bad extension-danger-line' : undefined}>
          {line.tone === 'danger' && <AlertTriangle size={14} aria-hidden="true" />}{line.text}
        </span>}
        description={line.detail ? <span className="extension-line" title={line.detail}>{line.detail}</span> : undefined} />)}
    </SettingsGroup>}

    {reviewing && <ExtensionInstallModal target={{ kind: 'update', summary }} onClose={() => setReviewing(false)} />}
    {uninstalling && <UninstallModal summary={summary} onClose={() => setUninstalling(false)} onDone={onBack} />}
  </div>
}

function ConnectionsGroup({ extensionId }: { extensionId: string }) {
  const view = useExtensionsStore((s) => s.connections[extensionId])
  const loadConnections = useExtensionsStore((s) => s.loadConnections)
  const setConnection = useExtensionsStore((s) => s.setConnection)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const threadsId = useId()
  useEffect(() => { loadConnections(extensionId).catch((cause) => setError(extensionErrorText(cause))) }, [extensionId, loadConnections])

  const change = async (key: string, task: () => Promise<unknown>) => {
    setPending(key)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setPending(null) }
  }

  return <>
    <SettingsGroup title="Connections" icon={MessageSquare}>
      <SettingsRow title="Threads" titleId={threadsId} control={<Select
        ariaLabelledBy={threadsId}
        value={view?.threadPolicy}
        disabled={!view || pending === 'threads'}
        options={THREAD_POLICY_OPTIONS}
        onChange={(threadPolicy) => void change('threads', () => setConnection({ extensionId, kind: 'threadPolicy', threadPolicy }))}
      />} />
      {error && <p className="settings-status-bad extension-group-line" role="alert">{error}</p>}
    </SettingsGroup>
    <SettingsGroup title="Bots" icon={Bot}>
      {view && view.bots.length === 0 && <p className="settings-muted extension-group-line">No bots yet.</p>}
      {view?.bots.map((bot) => <SettingsRow key={bot.botId} data-bot-id={bot.botId} title={bot.name} disabled={bot.disabled}
        control={<Switch checked={bot.connected} label={bot.name} disabled={bot.disabled || pending === bot.botId}
          onChange={(connected) => void change(bot.botId, () => setConnection({ extensionId, kind: 'bot', botId: bot.botId, connected }))} />} />)}
    </SettingsGroup>
  </>
}

function SettingsSection({ extensionId, spec }: { extensionId: string; spec: ExtensionSettingContribution[] }) {
  const view = useExtensionsStore((s) => s.settings[extensionId])
  const loadSettings = useExtensionsStore((s) => s.loadSettings)
  const updateSettings = useExtensionsStore((s) => s.updateSettings)
  const setSecret = useExtensionsStore((s) => s.setSecret)
  const deleteSecret = useExtensionsStore((s) => s.deleteSecret)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { loadSettings(extensionId).catch((cause) => setError(extensionErrorText(cause))) }, [extensionId, loadSettings])

  const save = (key: string, value: string | number | boolean | null) => {
    setError(null)
    updateSettings({ extensionId, values: { [key]: value } }).catch((cause) => setError(extensionErrorText(cause)))
  }
  const valueOf = (setting: ExtensionSettingContribution) => view?.values[setting.key] ?? setting.default

  return <SettingsGroup title="Settings" icon={Settings}>
    {spec.map((setting) => {
      const inputId = `extension-setting-${extensionId}-${setting.key}`
      if (setting.kind === 'secret') {
        const configured = Boolean(view?.secretsSet[setting.key])
        return <SecretRow key={setting.key} title={setting.label} inputId={inputId} fieldLabel={setting.label}
          description={configured ? 'Saved' : setting.description ?? 'Not set'}
          configured={configured}
          replaceLabel="Replace"
          onSave={(value) => setSecret(extensionId, setting.key, value)}
          actions={configured ? <ConfirmRemoveButton label={`Remove ${setting.label}`} onRemove={() => { deleteSecret(extensionId, setting.key).catch((cause) => setError(extensionErrorText(cause))) }} /> : undefined} />
      }
      const value = valueOf(setting)
      if (setting.kind === 'boolean') {
        return <SettingsRow key={setting.key} title={setting.label} description={setting.description}
          control={<Switch checked={value === true} label={setting.label} disabled={!view} onChange={(next) => save(setting.key, next)} />} />
      }
      if (setting.kind === 'select') {
        return <SettingsRow key={setting.key} title={setting.label} description={setting.description}
          control={<Select ariaLabel={setting.label} value={value === undefined ? '' : String(value)} disabled={!view}
            options={(setting.options ?? []).map((option) => ({ value: option.value, label: option.label }))}
            onChange={(next) => save(setting.key, next)} />} />
      }
      return <SettingsRow key={setting.key} title={setting.label} description={setting.description} htmlFor={inputId}
        control={<TextSetting id={inputId} number={setting.kind === 'number'} value={value === undefined ? '' : String(value)} disabled={!view}
          min={setting.minimum} max={setting.maximum}
          onCommit={(text) => save(setting.key, text === '' ? null : setting.kind === 'number' ? Number(text) : text)} />} />
    })}
    {error && <p className="settings-status-bad extension-group-line" role="alert">{error}</p>}
  </SettingsGroup>
}

/** A text or number field that saves on Enter or when focus leaves, only when the value changed. */
function TextSetting({ id, number, value, disabled, min, max, onCommit }: {
  id: string; number: boolean; value: string; disabled: boolean; min?: number; max?: number; onCommit: (text: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()) }
  return <input id={id} className="settings-input extension-setting-input" type={number ? 'number' : 'text'} value={draft} disabled={disabled}
    min={min} max={max} onChange={(event) => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={(event) => { if (event.key === 'Enter') commit() }} />
}

function UninstallModal({ summary, onClose, onDone }: { summary: ExtensionSummary; onClose: () => void; onDone: () => void }) {
  const uninstall = useExtensionsStore((s) => s.uninstall)
  const [removeData, setRemoveData] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { record } = summary
  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await uninstall({ extensionId: record.extensionId, expectedGeneration: record.generation, removeData })
      onClose()
      onDone()
    } catch (cause) {
      setError(extensionErrorText(cause))
      setBusy(false)
    }
  }
  return <Modal open title={`Uninstall ${record.manifest.name}?`} onClose={onClose} closeDisabled={busy}
    footer={<>
      <button type="button" className="settings-btn" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="button" className="settings-btn danger" data-action="confirm-uninstall" disabled={busy} onClick={() => void confirm()}>Uninstall</button>
    </>}>
    <label className="extension-consent">
      <Checkbox checked={removeData} disabled={busy} onChange={(event) => setRemoveData(event.target.checked)} />
      Also delete saved settings and data
    </label>
    {error && <p className="settings-status-bad" role="alert">{error}</p>}
  </Modal>
}
