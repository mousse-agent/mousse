import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { checkGoogleKey, normalizeAccountEmail, normalizeAppPassword } from '../../../shared/extensions/accountKeys'
import type { ExtensionAccountRow, ExtensionAccountsSpec, ExtensionSettingContribution } from '../../../shared/extensions/types'
import { ExternalLink, Loader2, User } from '../../lib/icons'
import { accountsKey, extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { openExternalUrl } from '../PullRequestMarkdown'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'

const APP_PASSWORDS_URL = 'https://myaccount.google.com/apppasswords'
const APP_PASSWORD_NOTE = 'Needs 2-Step Verification on the Google account. Work accounts may block app passwords.'
const SIGNED_IN_NOTICE_MS = 4000

/**
 * An extension's `accounts` setting: one row per connected account (default, sign out, make default, sign in again)
 * and Add account. Nothing secret is ever read back: the rows carry emails and status only.
 */
export function ExtensionAccountsGroup({ extensionId, extensionName, setting }: {
  extensionId: string
  extensionName: string
  setting: ExtensionSettingContribution & { accounts: ExtensionAccountsSpec }
}) {
  const key = setting.key
  const view = useExtensionsStore((s) => s.accounts[accountsKey(extensionId, key)])
  const loadAccounts = useExtensionsStore((s) => s.loadAccounts)
  const setDefaultAccount = useExtensionsStore((s) => s.setDefaultAccount)
  const removeAccount = useExtensionsStore((s) => s.removeAccount)
  const signInWithGoogle = useExtensionsStore((s) => s.signInWithGoogle)
  const cancelGoogleSignIn = useExtensionsStore((s) => s.cancelGoogleSignIn)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    // The list first (instant), then ask Google whether each sign-in still works.
    void loadAccounts(extensionId, key)
      .then(() => loadAccounts(extensionId, key, { check: true }))
      .catch((cause) => setError(extensionErrorText(cause)))
  }, [extensionId, key, loadAccounts])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), SIGNED_IN_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const act = async (email: string, task: () => Promise<unknown>) => {
    setPending(email)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setPending(null) }
  }

  const signInAgain = (email: string) => act(email, async () => {
    const signedIn = await signInWithGoogle({ extensionId, key, email }, openExternalUrl)
    setNotice(`Signed in as ${signedIn}`)
  })

  const accounts = view?.accounts ?? []
  const addLabel = accounts.length === 0 ? `Connect ${extensionName}` : 'Add account'

  return <SettingsGroup title={setting.label} icon={User} description={setting.description}
    action={<button type="button" className="settings-btn" data-action="add-account" disabled={!view} onClick={() => { setNotice(null); setAdding(true) }}>{addLabel}</button>}>
    {view && accounts.length === 0 && <p className="settings-muted extension-group-line">No accounts yet.</p>}
    {accounts.map((account) => <AccountRow key={account.email} account={account} busy={pending === account.email}
      onSignOut={() => void act(account.email, () => removeAccount(extensionId, key, account.email))}
      onMakeDefault={() => void act(account.email, () => setDefaultAccount(extensionId, key, account.email))}
      onSignInAgain={() => void signInAgain(account.email)}
      onCancel={() => void cancelGoogleSignIn(extensionId)} />)}
    {notice && <p className="settings-status-ok extension-group-line" role="status">{notice}</p>}
    {error && <p className="settings-status-bad extension-group-line" role="alert">{error}</p>}
    {adding && <AddAccountDialog extensionId={extensionId} extensionName={extensionName} settingKey={key} spec={setting.accounts}
      onClose={() => setAdding(false)}
      onAdded={(notice) => { setAdding(false); setNotice(notice) }} />}
  </SettingsGroup>
}

function AccountRow({ account, busy, onSignOut, onMakeDefault, onSignInAgain, onCancel }: {
  account: ExtensionAccountRow
  busy: boolean
  onSignOut: () => void
  onMakeDefault: () => void
  onSignInAgain: () => void
  onCancel: () => void
}) {
  const signedOut = account.status === 'needs_sign_in'
  const parts = [account.isDefault ? 'Default' : null, account.method === 'app-password' ? 'App password' : null].filter(Boolean)
  const description = signedOut
    ? <span className="settings-status-warn">Signed out by Google</span>
    : parts.length > 0 ? parts.join(' · ') : undefined
  return <SettingsRow data-account={account.email} title={account.email} description={description}
    control={<div className="extension-account-actions">
      {busy && signedOut
        ? <>
          <span className="extension-account-waiting" role="status"><Loader2 size={14} className="icon-spin" aria-hidden="true" />Waiting for Google…</span>
          <button type="button" className="settings-btn" onClick={onCancel}>Cancel</button>
        </>
        : <>
          {signedOut && <button type="button" className="settings-btn" data-action="sign-in-again" disabled={busy} onClick={onSignInAgain}>Sign in again</button>}
          {!account.isDefault && !signedOut && <button type="button" className="settings-btn" data-action="make-default" disabled={busy} onClick={onMakeDefault}>Make default</button>}
          <button type="button" className="settings-btn" data-action="sign-out" disabled={busy} onClick={onSignOut}>Sign out</button>
        </>}
    </div>} />
}

type KeyMode = 'json' | 'parts'

/** Add account: make a Google key, paste it, sign in. Or, where the extension allows it, an email and app password. */
function AddAccountDialog({ extensionId, extensionName, settingKey, spec, onClose, onAdded }: {
  extensionId: string
  extensionName: string
  settingKey: string
  spec: ExtensionAccountsSpec
  onClose: () => void
  /** What the group says once the account is added. */
  onAdded: (notice: string) => void
}) {
  const signInWithGoogle = useExtensionsStore((s) => s.signInWithGoogle)
  const cancelGoogleSignIn = useExtensionsStore((s) => s.cancelGoogleSignIn)
  const addAppPassword = useExtensionsStore((s) => s.addAppPassword)
  const [method, setMethod] = useState<'google' | 'app-password'>(spec.google ? 'google' : 'app-password')
  const [keyMode, setKeyMode] = useState<KeyMode>('json')
  const [keyJson, setKeyJson] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [email, setEmail] = useState('')
  const [appPassword, setAppPassword] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ids = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const cancelled = useRef(false)

  const keyInput = keyMode === 'json' ? { keyJson } : { clientId, clientSecret }
  const typed = keyMode === 'json' ? keyJson.trim() !== '' : clientId.trim() !== '' || clientSecret.trim() !== ''
  const keyCheck = checkGoogleKey(keyInput)
  const keyProblem = typed && !keyCheck.ok ? keyCheck.message : null

  const close = () => {
    if (waiting) { cancelled.current = true; void cancelGoogleSignIn(extensionId) }
    setKeyJson(''); setClientSecret(''); setAppPassword('')
    onClose()
  }

  const signIn = async () => {
    if (!keyCheck.ok) return
    cancelled.current = false
    setWaiting(true)
    setError(null)
    try {
      const signedIn = await signInWithGoogle({ extensionId, key: settingKey, ...keyInput }, openExternalUrl)
      setKeyJson(''); setClientSecret('')
      onAdded(`Signed in as ${signedIn}`)
    } catch (cause) {
      if (!cancelled.current) setError(extensionErrorText(cause))
      setWaiting(false)
    }
  }

  const cancelSignIn = () => {
    cancelled.current = true
    setWaiting(false)
    void cancelGoogleSignIn(extensionId)
  }

  const saveAppPassword = async () => {
    setSaving(true)
    setError(null)
    try {
      await addAppPassword({ extensionId, key: settingKey, email, appPassword })
      setAppPassword('')
      onAdded(`Added ${normalizeAccountEmail(email) ?? email}`)
    } catch (cause) {
      setError(extensionErrorText(cause))
      setSaving(false)
    }
  }

  const readFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || file.size > 16 * 1024) return
    void file.text().then((text) => { setKeyMode('json'); setKeyJson(text) })
  }

  const appEmail = normalizeAccountEmail(email)
  const appPasswordOk = normalizeAppPassword(appPassword) !== undefined

  return <Modal open title={`Connect ${extensionName}`} onClose={close} keepOnBackdrop={waiting}
    footer={method === 'app-password'
      ? <button type="button" className="settings-btn primary" data-action="save-app-password" disabled={saving || !appEmail || !appPasswordOk} onClick={() => void saveAppPassword()}>Save</button>
      : undefined}>
    {method === 'google' && spec.google
      ? <div className="provider-login-body extension-accounts-add">
        <section className="extension-accounts-step" aria-labelledby={`${ids}-step1`}>
          <h3 id={`${ids}-step1`} className="extension-accounts-step-title">1. Create your Google key</h3>
          <ol className="extension-accounts-guide">
            <li>Sign in with the Google account you want to connect.</li>
            <li>Click Continue.</li>
            <li>Download the JSON, or copy the client ID and secret.</li>
          </ol>
          {spec.google.setupUrl && <button type="button" className="settings-btn" data-action="open-setup" onClick={() => openExternalUrl(spec.google!.setupUrl!)}>
            <ExternalLink size={14} />Create your Google key
          </button>}
        </section>
        <section className="extension-accounts-step" aria-labelledby={`${ids}-step2`}>
          <h3 id={`${ids}-step2`} className="extension-accounts-step-title">2. Paste the key</h3>
          {keyMode === 'json'
            ? <>
              <label className="provider-login-hint" htmlFor={`${ids}-json`}>The downloaded JSON file</label>
              <textarea id={`${ids}-json`} className="provider-login-input extension-accounts-json" spellCheck={false} autoComplete="off" disabled={waiting}
                placeholder={'{"installed":{"client_id":…}}'} value={keyJson} onChange={(event) => setKeyJson(event.target.value)} />
              <div className="provider-login-actions">
                <button type="button" className="settings-btn" disabled={waiting} onClick={() => fileRef.current?.click()}>Choose file</button>
                <button type="button" className="provider-login-linkbutton" disabled={waiting} onClick={() => setKeyMode('parts')}>Enter client ID and secret instead</button>
              </div>
              <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={readFile} />
            </>
            : <>
              <label className="provider-login-hint" htmlFor={`${ids}-id`}>Client ID</label>
              <input id={`${ids}-id`} className="provider-login-input" spellCheck={false} autoComplete="off" disabled={waiting} value={clientId} onChange={(event) => setClientId(event.target.value)} />
              <label className="provider-login-hint" htmlFor={`${ids}-secret`}>Client secret</label>
              <input id={`${ids}-secret`} className="provider-login-input" type="password" spellCheck={false} autoComplete="off" disabled={waiting} value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} />
              <button type="button" className="provider-login-linkbutton" disabled={waiting} onClick={() => setKeyMode('json')}>Paste the JSON file instead</button>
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
              <button type="button" className="settings-btn" data-action="cancel-sign-in" onClick={cancelSignIn}>Cancel</button>
            </div>
            : <button type="button" className="settings-btn primary" data-action="sign-in-google" disabled={!keyCheck.ok} onClick={() => void signIn()}>Sign in with Google</button>}
        </section>
        {error && <p className="settings-status-bad provider-login-hint" role="alert">{error}</p>}
        {spec.appPassword && !waiting && <button type="button" className="provider-login-linkbutton" data-action="use-app-password" onClick={() => { setError(null); setMethod('app-password') }}>Use an app password instead</button>}
      </div>
      : <div className="provider-login-body extension-accounts-add">
        <label className="provider-login-hint" htmlFor={`${ids}-email`}>Email</label>
        <input id={`${ids}-email`} className="provider-login-input" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
        <label className="provider-login-hint" htmlFor={`${ids}-app`}>App password</label>
        <input id={`${ids}-app`} className="provider-login-input" type="password" autoComplete="off" spellCheck={false} value={appPassword} onChange={(event) => setAppPassword(event.target.value)} />
        {appPassword.trim() !== '' && !appPasswordOk && <p className="settings-status-bad provider-login-hint" role="alert">An app password is 16 letters.</p>}
        <p className="provider-login-hint">{spec.appPassword?.note ?? APP_PASSWORD_NOTE}</p>
        <button type="button" className="settings-btn" onClick={() => openExternalUrl(spec.appPassword?.helpUrl ?? APP_PASSWORDS_URL)}>
          <ExternalLink size={14} />Make an app password
        </button>
        {error && <p className="settings-status-bad provider-login-hint" role="alert">{error}</p>}
        {spec.google && <button type="button" className="provider-login-linkbutton" onClick={() => { setError(null); setMethod('google') }}>Sign in with Google instead</button>}
      </div>}
  </Modal>
}
