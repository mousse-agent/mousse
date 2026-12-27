import { useEffect, useId, useRef, useState } from 'react'
import type { ExtensionAccountsSpec, ExtensionConnectionsView, ExtensionSettingContribution, ExtensionSummary, ExtensionThreadPolicy } from '../../../shared/extensions/types'
import { ArrowLeft, Check, ChevronDown, Plus } from '../../lib/icons'
import { accountsKey, extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { BotFace } from '../bots/face/BotFace'
import { MenuButton } from '../changes/MenuButton'
import { RowMenu } from '../integrations/RowMenu'
import { ConfirmRemoveButton } from '../settings/IconButtons'
import { SecretRow } from '../settings/SecretRow'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { Checkbox } from '../ui/Tick'
import { ConnectDialog, ExtensionAccountsGroup } from './ExtensionAccountsGroup'
import { ExtensionScreenshotStrip } from './ExtensionScreenshots'
import { ExtensionDetails, ExtensionLogo, ExtensionMenu, extensionProblem, ExtensionSwitch, MadeBy, missingSettingsOf, useExtensionBots, type ExtensionActions } from './extensionUi'

const THREAD_POLICY_OPTIONS: Array<{ value: ExtensionThreadPolicy; label: string }> = [
  { value: 'all', label: 'All threads' },
  { value: 'project-only', label: 'Per project only' },
  { value: 'off', label: 'Off' }
]

type AccountsSetting = ExtensionSettingContribution & { accounts: ExtensionAccountsSpec }
const isAccountsSetting = (setting: ExtensionSettingContribution | undefined): setting is AccountsSetting => setting?.kind === 'accounts' && Boolean(setting.accounts)
const settingInputId = (extensionId: string, key: string) => `extension-setting-${extensionId}-${key}`

/**
 * One installed extension. Until its required settings have a value: one card with the next step, what it can do, and
 * Details. After that: its accounts, who can use it, its settings and Details.
 */
export function ExtensionDetailView({ summary, actions, error, onBack }: { summary: ExtensionSummary; actions: ExtensionActions; error: string | null; onBack: () => void }) {
  const { record } = summary
  const { extensionId, manifest } = record
  const [filling, setFilling] = useState(false)

  const settings = manifest.contributes?.settings ?? []
  const accounts = settings.find(isAccountsSetting)
  const others = settings.filter((setting) => setting.kind !== 'accounts')
  const missing = missingSettingsOf(summary)
  const problem = extensionProblem(summary)
  const highlights = manifest.highlights ?? []
  // The step leads to the fields; they stay until every one that is needed is filled in.
  const showFields = missing.length === 0 || (filling && missing[0]!.kind !== 'accounts')
  useEffect(() => { if (filling && missing[0]) document.getElementById(settingInputId(extensionId, missing[0].key))?.focus() }, [filling]) // eslint-disable-line react-hooks/exhaustive-deps

  return <div className="extension-detail" data-extension-detail={extensionId}>
    <button type="button" className="settings-btn extension-back" onClick={onBack}><ArrowLeft size={14} />Extensions</button>
    <header className="extension-detail-head">
      <ExtensionLogo src={summary.iconDataUrl} size="lg" name={manifest.name} />
      <div className="extension-detail-title">
        <h2 className="settings-page-title">{manifest.name}</h2>
        <MadeBy publisher={summary.publisherName ?? manifest.publisher} tier={record.trustTier} />
      </div>
      <div className="extension-detail-actions">
        <ExtensionMenu summary={summary} actions={actions} page />
        <ExtensionSwitch summary={summary} actions={actions} />
      </div>
    </header>
    {manifest.description && <p className="extension-detail-desc">{manifest.description}</p>}
    {problem && <p className={`extension-detail-problem settings-status-${problem.tone}`} role="status">
      {problem.text}
      {record.status === 'update-pending-approval' && <button type="button" className="settings-btn" data-action="review-update" onClick={() => actions.update(summary)}>See what’s new</button>}
    </p>}
    {error && <p className="settings-status-bad" role="alert">{error}</p>}

    {missing.length > 0 && !showFields && <SetupCard summary={summary} missing={missing} onFill={() => setFilling(true)} />}
    {accounts && (missing.length === 0 || summary.accounts.length > 0) && <ExtensionAccountsGroup extensionId={extensionId} extensionName={manifest.name} setting={accounts} />}
    {missing.length === 0 && <WhoCanUseIt summary={summary} accountsSetting={accounts?.key} />}
    {others.length > 0 && showFields && <SettingsSection extensionId={extensionId} spec={others} />}
    {missing.length > 0 && highlights.length > 0 && <SettingsGroup title="What it can do" className="extension-highlights">
      <ul>{highlights.map((line) => <li key={line}><Check size={14} strokeWidth={2} aria-hidden="true" />{line}</li>)}</ul>
    </SettingsGroup>}
    <ExtensionDetails authority={record.approvedAuthority} version={record.version}>
      <ExtensionScreenshotStrip extensionId={extensionId} name={manifest.name} expectedCount={summary.screenshotCount ?? 0} flush />
    </ExtensionDetails>
  </div>
}

/** The one thing to do before it can be used: connect an account, or fill in its keys. */
function SetupCard({ summary, missing, onFill }: { summary: ExtensionSummary; missing: ExtensionSettingContribution[]; onFill: () => void }) {
  const [connecting, setConnecting] = useState(false)
  const { extensionId, manifest: { name }, status } = summary.record
  const next = missing[0]!
  const off = status === 'disabled' && next.kind === 'accounts'
  const [title, button] = next.kind === 'accounts' ? [`Connect your ${name} to start`, `Connect ${name}`]
    : missing.some((setting) => setting.kind !== 'secret') ? ['Set it up to start', 'Set up']
      : missing.length === 1 ? ['Add your key to start', 'Add key'] : ['Add your keys to start', 'Add keys']
  return <section className="extension-setup" aria-label={title}>
    <div className="extension-setup-text">
      <h3>{title}</h3>
      <p>{off ? 'Turn it on first.' : 'Then choose which bots can use it.'}</p>
    </div>
    <button type="button" className="btn btn-primary" data-action="set-up" disabled={off} onClick={() => (next.kind === 'accounts' ? setConnecting(true) : onFill())}>{button}</button>
    {connecting && isAccountsSetting(next) && <ConnectDialog extensionId={extensionId} extensionName={name} settingKey={next.key} spec={next.accounts} onClose={() => setConnecting(false)} />}
  </section>
}

/** The accounts a bot, or every thread, may use: all of them, or the ticked ones. The last ticked one can't be unticked. */
function AccountsChoice({ name, accounts, chosen, onChoose }: { name: string; accounts: string[]; chosen: string[] | undefined; onChoose: (accounts: string[] | null) => Promise<void> }) {
  /** What was just picked, shown until the service has it. */
  const [picked, setPicked] = useState<{ accounts: string[] | null } | null>(null)
  const latest = useRef(0)
  // Only what is connected here counts: a bot that moved here can keep an account of its earlier computer.
  const choice = picked ? picked.accounts : chosen?.filter((email) => accounts.includes(email)) ?? null
  const choose = (next: string[] | null) => {
    const mine = ++latest.current
    setPicked({ accounts: next })
    void onChoose(next).finally(() => { if (mine === latest.current) setPicked(null) })
  }
  const value = !choice ? 'All accounts' : choice.length === 1 ? choice[0]! : `${choice.length} accounts`
  return <MenuButton label={`${name}: ${value}`} title={choice?.join(', ') || value} className="ui-select extension-accounts-choice" items={[
    { label: 'All accounts', box: true, checked: !choice, locked: !choice, lineAfter: accounts.length > 0, onSelect: () => choose(null) },
    ...accounts.map((email) => {
      const on = choice?.includes(email) === true
      return {
        label: email, title: email, box: true, checked: on, locked: on && choice?.length === 1,
        onSelect: () => choose(accounts.filter((other) => (other === email ? !on : choice?.includes(other))))
      }
    })
  ]}>
    <span className="ui-select-value">{value}</span>
    <ChevronDown size={14} className="ui-select-chevron" aria-hidden="true" />
  </MenuButton>
}

/** The bots that have it, each with a switch, and the threads it is on in. + gives it to another bot. */
function WhoCanUseIt({ summary, accountsSetting }: { summary: ExtensionSummary; accountsSetting: string | undefined }) {
  const { extensionId } = summary.record
  const view = useExtensionsStore((s) => s.connections[extensionId])
  const loadConnections = useExtensionsStore((s) => s.loadConnections)
  const setConnection = useExtensionsStore((s) => s.setConnection)
  const accounts = (useExtensionsStore((s) => (accountsSetting ? s.accounts[accountsKey(extensionId, accountsSetting)]?.accounts : undefined)) ?? summary.accounts).map((account) => account.email)
  const known = useExtensionBots()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  /** Bots switched off here stay in place until the page is left, so a slip is one click to undo. */
  const [switchedOff, setSwitchedOff] = useState<readonly string[]>([])
  const threadsId = useId()
  useEffect(() => { loadConnections(extensionId).catch((cause) => setError(extensionErrorText(cause))) }, [extensionId, loadConnections])

  const change = async (key: string, task: () => Promise<unknown>) => {
    setPending(key)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setPending(null) }
  }
  const connect = (botId: string, connected: boolean) => {
    if (!connected) setSwitchedOff((ids) => [...ids, botId])
    void change(botId, () => setConnection({ extensionId, kind: 'bot', botId, connected }))
  }

  /** Beside a bot's switch, or the threads' choice: only where there is something to choose. */
  const accountsChoice = (name: string, chosen: string[] | undefined, botId?: string) => accountsSetting && view && (accounts.length > 1 || chosen)
    ? <AccountsChoice name={name} accounts={accounts} chosen={chosen}
        onChoose={(next) => change('accounts', () => setConnection({ extensionId, kind: 'accounts', ...(botId ? { botId } : {}), accounts: next }))} />
    : null

  const bots: ExtensionConnectionsView['bots'] = view?.bots ?? []
  const has = bots.filter((bot) => bot.connected || switchedOff.includes(bot.botId))
  const more = bots.filter((bot) => !has.includes(bot))
  return <SettingsGroup title="Who can use it"
    action={more.length > 0 ? <RowMenu label="Add a bot" icon={Plus} disabled={pending !== null} items={more.map((bot) => ({ label: bot.name, action: `add-bot-${bot.botId}`, onSelect: () => connect(bot.botId, true) }))} /> : undefined}>
    {has.map((bot) => {
      const look = known.find((row) => row.id === bot.botId)?.look
      return <SettingsRow key={bot.botId} className="extension-who" data-bot-id={bot.botId} title={bot.name}
        leading={look ? <BotFace look={look} state="idle" size={28} view="head" still /> : undefined}
        control={<>
          {accountsChoice(bot.name, bot.accounts, bot.botId)}
          <Switch checked={bot.connected} label={bot.name} disabled={pending === bot.botId} onChange={(connected) => connect(bot.botId, connected)} />
        </>} />
    })}
    <SettingsRow title="Threads" className="extension-who" titleId={threadsId} control={<>
      {accountsChoice('Threads', view?.threadAccounts)}
      <Select
        ariaLabelledBy={threadsId}
        value={view?.threadPolicy}
        disabled={!view || pending === 'threads'}
        options={THREAD_POLICY_OPTIONS}
        onChange={(threadPolicy) => void change('threads', () => setConnection({ extensionId, kind: 'threadPolicy', threadPolicy }))}
      />
    </>} />
    {error && <p className="settings-status-bad extension-group-line" role="alert">{error}</p>}
  </SettingsGroup>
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

  return <SettingsGroup title="Settings">
    {spec.map((setting) => {
      const inputId = settingInputId(extensionId, setting.key)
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

export function ExtensionUninstallModal({ summary, onClose }: { summary: ExtensionSummary; onClose: () => void }) {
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
