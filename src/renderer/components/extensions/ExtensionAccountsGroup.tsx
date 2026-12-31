import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { checkGoogleKey } from '../../../shared/extensions/accountKeys'
import type { ExtensionAccountRow, ExtensionAccountsSpec, ExtensionSettingContribution } from '../../../shared/extensions/types'
import { ArrowUpRight, ChevronLeft, ExternalLink, Loader2, Plus } from '../../lib/icons'
import { accountsKey, extensionErrorText } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { openExternalUrl } from '../pullRequestPanelLogic'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { useComputerExtensions, useShownComputer } from './extensionComputers'

/**
 * One try at a time to connect an account, named by this window. Cancelling ends it in the service as well, and
 * whatever a cancelled or replaced try still answers changes nothing here.
 */
function useConnectAttempt(extensionId: string) {
  const cancelConnect = useComputerExtensions((s) => s.cancelConnect)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const current = useRef<string | null>(null)

  /** Whether it connected. `openPage` opens a page only while this try still counts. */
  const run = async (connect: (attemptId: string, openPage: (url: string) => void) => Promise<void>): Promise<boolean> => {
    const attemptId = crypto.randomUUID()
    const counts = () => current.current === attemptId
    current.current = attemptId
    setRunning(true)
    setError(null)
    let failure: string | null = null
    try { await connect(attemptId, (url) => { if (counts()) openExternalUrl(url) }) } catch (cause) { failure = extensionErrorText(cause) }
    if (!counts()) return false
    current.current = null
    setRunning(false)
    setError(failure)
    return failure === null
  }

  const cancel = () => {
    const attemptId = current.current
    if (!attemptId) return
    current.current = null
    setRunning(false)
    void cancelConnect(extensionId, attemptId).catch(() => undefined)
  }

  return { running, error, clearError: () => setError(null), run, cancel }
}
type ConnectAttempt = ReturnType<typeof useConnectAttempt>

/**
 * An extension's `accounts` setting: one row per connected account and a way to add one. Nothing secret is ever read
 * back: the rows carry emails and status only.
 */
export function ExtensionAccountsGroup({ extensionId, extensionName, setting }: {
  extensionId: string
  extensionName: string
  setting: ExtensionSettingContribution & { accounts: ExtensionAccountsSpec }
}) {
  const key = setting.key
  const view = useComputerExtensions((s) => s.accounts[accountsKey(extensionId, key)])
  const loadAccounts = useComputerExtensions((s) => s.loadAccounts)
  const setDefaultAccount = useComputerExtensions((s) => s.setDefaultAccount)
  const removeAccount = useComputerExtensions((s) => s.removeAccount)
  const signInWithGoogle = useComputerExtensions((s) => s.signInWithGoogle)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  /** The open dialog: a new account, or the app-password account it reconnects. */
  const [dialog, setDialog] = useState<{ email?: string } | null>(null)
  const googleAgain = useConnectAttempt(extensionId)

  useEffect(() => {
    // The list first (instant), then whether each account still works.
    void loadAccounts(extensionId, key)
      .then(() => loadAccounts(extensionId, key, { check: true }))
      .catch((cause) => setError(extensionErrorText(cause)))
  }, [extensionId, key, loadAccounts])

  const act = async (email: string, task: () => Promise<unknown>) => {
    setPending(email)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setPending(null) }
  }

  const reconnect = (account: ExtensionAccountRow) => {
    if (account.method === 'app-password') { setDialog({ email: account.email }); return }
    void act(account.email, () => googleAgain.run((attemptId, openPage) => signInWithGoogle({ extensionId, key, attemptId, email: account.email }, openPage)))
  }

  const accounts = view?.accounts ?? []
  const add = { type: 'button' as const, 'data-action': 'add-account', disabled: !view || googleAgain.running, onClick: () => setDialog({}) }

  return <SettingsGroup title={setting.label} description={setting.description}
    action={accounts.length === 0
      ? <button {...add} className="settings-btn">Connect {extensionName}</button>
      : <button {...add} className="settings-icon-btn" title="Add account" aria-label="Add account"><Plus size={14} aria-hidden="true" /></button>}>
    {accounts.map((account) => <AccountRow key={account.email} account={account} busy={pending === account.email || googleAgain.running}
      waiting={pending === account.email && googleAgain.running}
      onMakeDefault={() => void act(account.email, () => setDefaultAccount(extensionId, key, account.email))}
      onDisconnect={() => void act(account.email, () => removeAccount(extensionId, key, account.email))}
      onReconnect={() => reconnect(account)}
      onCancel={googleAgain.cancel} />)}
    {(error ?? googleAgain.error) && <p className="settings-status-bad extension-group-line" role="alert">{error ?? googleAgain.error}</p>}
    {dialog && <ConnectDialog extensionId={extensionId} extensionName={extensionName} settingKey={key} spec={setting.accounts} email={dialog.email} onClose={() => setDialog(null)} />}
  </SettingsGroup>
}

function AccountRow({ account, busy, waiting, onMakeDefault, onDisconnect, onReconnect, onCancel }: {
  account: ExtensionAccountRow
  busy: boolean
  /** Its Google sign-in is open in the browser. */
  waiting: boolean
  onMakeDefault: () => void
  onDisconnect: () => void
  onReconnect: () => void
  onCancel: () => void
}) {
  return <SettingsRow data-account={account.email} className="extension-account"
    title={<span title={account.email}>{account.email}</span>}
    control={<>
      {account.isDefault && <span>Default</span>}
      {waiting
        ? <>
          <span className="extension-account-waiting" role="status"><Loader2 size={14} className="icon-spin" aria-hidden="true" />Waiting for Google…</span>
          <button type="button" className="settings-btn" onClick={onCancel}>Cancel</button>
        </>
        : account.status === 'needs_sign_in' && <button type="button" className="settings-btn extension-account-reconnect" data-action="reconnect" disabled={busy}
          title="This account stopped working" aria-label={`Reconnect ${account.email}`} onClick={onReconnect}>Reconnect</button>}
      <RowMenu label={`${account.email} actions`} disabled={busy} items={[
        ...(account.isDefault ? [] : [{ label: 'Make default', action: 'make-default', onSelect: onMakeDefault }]),
        { label: 'Disconnect', action: 'disconnect', danger: true, onSelect: onDisconnect }
      ]} />
    </>} />
}

interface ConnectProps {
  extensionId: string
  settingKey: string
  spec: ExtensionAccountsSpec
  attempt: ConnectAttempt
  onConnected: () => void
}

/** Connect an account: an email and app password first, and the Google key steps behind "Work or school account?". */
export function ConnectDialog({ extensionId, extensionName, settingKey, spec, email, onClose }: {
  extensionId: string
  extensionName: string
  settingKey: string
  spec: ExtensionAccountsSpec
  /** The app-password account it reconnects. */
  email?: string
  onClose: () => void
}) {
  const attempt = useConnectAttempt(extensionId)
  const { place, several } = useShownComputer()
  const [method, setMethod] = useState<'app-password' | 'google'>(spec.appPassword ? 'app-password' : 'google')
  const [ready, setReady] = useState(false)
  const formId = useId()
  const close = () => { attempt.cancel(); onClose() }
  const show = (next: typeof method) => { attempt.cancel(); attempt.clearError(); setReady(false); setMethod(next) }
  const props = { extensionId, settingKey, spec, attempt, onConnected: onClose }

  return <Modal open title={`Connect ${extensionName}${several ? ` on ${place}` : ''}`} onClose={close} className="extension-connect"
    headerStart={method === 'google' && spec.appPassword
      ? <button type="button" className="settings-icon-btn" data-action="use-app-password" title="Back" aria-label="Back to app password" onClick={() => show('app-password')}><ChevronLeft size={16} aria-hidden="true" /></button>
      : undefined}
    footer={method === 'app-password'
      ? <>
        {spec.google && !email && <button type="button" className="extension-account-link" data-action="use-google-key" onClick={() => show('google')}>Work or school account?</button>}
        <button type="submit" form={formId} className="settings-btn primary" data-action="connect" disabled={!ready || attempt.running}>
          {attempt.running && <Loader2 size={14} className="icon-spin" aria-hidden="true" />}{attempt.running ? 'Connecting…' : 'Connect'}
        </button>
      </>
      : undefined}>
    {method === 'app-password'
      ? <AppPasswordForm {...props} formId={formId} knownEmail={email} onReady={setReady} />
      : <GoogleKeySteps {...props} />}
  </Modal>
}

function AppPasswordForm({ extensionId, settingKey, spec, attempt, onConnected, formId, knownEmail, onReady }: ConnectProps & {
  formId: string
  knownEmail?: string
  /** Whether both fields hold something. */
  onReady: (ready: boolean) => void
}) {
  const connectAppPassword = useComputerExtensions((s) => s.connectAppPassword)
  const [email, setEmail] = useState(knownEmail ?? '')
  const [appPassword, setAppPassword] = useState('')
  const { createUrl, note, noteUrl } = spec.appPassword ?? {}
  useEffect(() => onReady(email.trim() !== '' && appPassword.trim() !== ''), [email, appPassword, onReady])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (attempt.running) return
    if (await attempt.run((attemptId) => connectAppPassword({ extensionId, key: settingKey, attemptId, email, appPassword }))) onConnected()
  }
  const typed = (set: (value: string) => void) => (event: ChangeEvent<HTMLInputElement>) => { attempt.clearError(); set(event.target.value) }

  return <form id={formId} className="extension-account-form" noValidate onSubmit={(event) => void submit(event)}>
    <label htmlFor={`${formId}-email`}>Email</label>
    <input id={`${formId}-email`} className="provider-login-input" type="email" autoComplete="off" spellCheck={false} autoFocus={!knownEmail}
      disabled={Boolean(knownEmail) || attempt.running} value={email} onChange={typed(setEmail)} />
    <div className="extension-account-label">
      <label htmlFor={`${formId}-password`}>App password</label>
      {createUrl && <OutsideLink url={createUrl} label="Create one" />}
    </div>
    <input id={`${formId}-password`} className="provider-login-input" type="password" autoComplete="off" spellCheck={false}
      disabled={attempt.running} value={appPassword} onChange={typed(setAppPassword)} />
    {note && (noteUrl ? <OutsideLink url={noteUrl} label={note} /> : <p>{note}</p>)}
    {attempt.error && <p className="settings-status-bad" role="alert">{attempt.error}</p>}
  </form>
}

/** Opens a page in the browser. */
function OutsideLink({ url, label }: { url: string; label: string }) {
  return <button type="button" className="extension-account-link" onClick={() => openExternalUrl(url)}>{label}<ArrowUpRight size={13} aria-hidden="true" /></button>
}

/** Make a Google key, paste it, sign in: for accounts whose company blocks app passwords. */
function GoogleKeySteps({ extensionId, settingKey, spec, attempt, onConnected }: ConnectProps) {
  const signInWithGoogle = useComputerExtensions((s) => s.signInWithGoogle)
  const [asJson, setAsJson] = useState(true)
  const [keyJson, setKeyJson] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const ids = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const waiting = attempt.running

  const keyInput = asJson ? { keyJson } : { clientId, clientSecret }
  const typed = Object.values(keyInput).some((value) => value.trim() !== '')
  const keyCheck = checkGoogleKey(keyInput)
  const keyProblem = typed && !keyCheck.ok ? keyCheck.message : null

  const signIn = async () => {
    if (await attempt.run((attemptId, openPage) => signInWithGoogle({ extensionId, key: settingKey, attemptId, ...keyInput }, openPage))) onConnected()
  }

  const readFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || file.size > 16 * 1024) return
    void file.text().then(setKeyJson)
  }

  return <div className="provider-login-body extension-accounts-add">
    <section className="extension-accounts-step" aria-labelledby={`${ids}-step1`}>
      <h3 id={`${ids}-step1`} className="extension-accounts-step-title">1. Create your Google key</h3>
      <div className="extension-accounts-guide">
        <p>Sign in with the Google account you want to connect.</p>
        <p>Click Continue.</p>
        <p>Download the JSON, or copy the client ID and secret.</p>
      </div>
      {spec.google?.setupUrl && <button type="button" className="settings-btn" data-action="open-setup" autoFocus onClick={() => openExternalUrl(spec.google!.setupUrl!)}>
        <ExternalLink size={14} aria-hidden="true" />Create your Google key
      </button>}
    </section>
    <section className="extension-accounts-step" aria-labelledby={`${ids}-step2`}>
      <h3 id={`${ids}-step2`} className="extension-accounts-step-title">2. Paste the key</h3>
      {asJson
        ? <>
          <textarea className="provider-login-input extension-accounts-json" aria-label="The downloaded JSON file" spellCheck={false} autoComplete="off" disabled={waiting}
            placeholder={'{"installed":{"client_id":…}}'} value={keyJson} onChange={(event) => setKeyJson(event.target.value)} />
          <div className="provider-login-actions">
            <button type="button" className="settings-btn" disabled={waiting} onClick={() => fileRef.current?.click()}>Choose file</button>
            <button type="button" className="extension-account-link" disabled={waiting} onClick={() => setAsJson(false)}>Enter client ID and secret instead</button>
          </div>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={readFile} />
        </>
        : <>
          <label className="provider-login-hint" htmlFor={`${ids}-id`}>Client ID</label>
          <input id={`${ids}-id`} className="provider-login-input" spellCheck={false} autoComplete="off" disabled={waiting} value={clientId} onChange={(event) => setClientId(event.target.value)} />
          <label className="provider-login-hint" htmlFor={`${ids}-secret`}>Client secret</label>
          <input id={`${ids}-secret`} className="provider-login-input" type="password" spellCheck={false} autoComplete="off" disabled={waiting} value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} />
          <button type="button" className="extension-account-link" disabled={waiting} onClick={() => setAsJson(true)}>Paste the JSON file instead</button>
        </>}
      {keyProblem && <p className="settings-status-bad provider-login-hint" role="alert">{keyProblem}</p>}
    </section>
    <section className="extension-accounts-step" aria-labelledby={`${ids}-step3`}>
      <h3 id={`${ids}-step3`} className="extension-accounts-step-title">3. Sign in</h3>
      {waiting
        ? <div className="provider-login-actions">
          <div className="provider-login-loading" role="status">
            <Loader2 size={16} className="icon-spin" aria-hidden="true" />
            <span>Waiting for you to finish in the browser…</span>
          </div>
          <button type="button" className="settings-btn" data-action="cancel-sign-in" onClick={attempt.cancel}>Cancel</button>
        </div>
        : <button type="button" className="settings-btn primary" data-action="sign-in-google" disabled={!keyCheck.ok} onClick={() => void signIn()}>Sign in with Google</button>}
      {attempt.error && <p className="settings-status-bad provider-login-hint" role="alert">{attempt.error}</p>}
    </section>
    {spec.google?.note && <p className="provider-login-hint">{spec.google.note}</p>}
  </div>
}
