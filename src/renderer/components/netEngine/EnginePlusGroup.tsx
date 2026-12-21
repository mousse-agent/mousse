import { useEffect, useRef, useState, type FormEvent } from 'react'
import googleLogo from '../../assets/provider-icons/google-color.svg'
import { AlertTriangle, Cloud, ExternalLink, Image, Logout, RefreshCw, X } from '../../lib/icons'
import { formatCountdown, secondsLeft } from '../../lib/countdown'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { plusLinked, type NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_CODE_REJECTED, plausibleEmail, plusSignInUrl, type PlusSignInWay } from '../../../shared/netEngine/plusLink'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { errorText } from '../devices/useDaemonCall'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import {
  clearOfflineSignInError,
  openPlusDashboard,
  openPlusPage,
  signInTurningNetworkingOn,
  useOfflineSignIn
} from './usePlusAccount'
import { HiddenEmail } from '../ui/HiddenEmail'
import { PlusAvatar, retryPlusPictures } from '../profiles/PlusAvatar'
import { linkResultText, mousseRelayLine, planLine, plusNotices, plusStateWord } from './plusRows'
import { PlusPicturePicker } from './PlusPicturePicker'
import './plus-sign-in.css'

/** Where "Use a self-hosted relay" goes: Your own relay, under This computer → Reach. */
export const OWN_RELAY_SECTION = 'this-computer'
export const OWN_RELAY_ANCHOR = 'devices-own-relay'

/**
 * How each pending sign-in continues in the browser, by its code: kept outside the component so Open again still
 * carries the email or Google after Settings switches sections and back.
 */
const signInWays = new Map<string, PlusSignInWay>()

/**
 * Whether this Plus finishes sign-in only with a typed code (an older Plus, whose start gave no browser page).
 * Learned from a start or a pending sign-in, and kept outside the component like `signInWays`. Until then the card
 * offers one Sign in with Mousse Plus button: a newer Plus's page asks for the email or Google itself.
 */
let typedCodePlus = false

/** Forgets what the card learned about the sign-in, or starts it as for an older Plus (tests). */
export function forgetPlusSignIn(typedCode = false): void {
  typedCodePlus = typedCode
  signInWays.clear()
}

/** Ticks once a second while `active`, for the code's countdown. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/**
 * Mousse Plus at the top of Settings → Devices. Signed out, it offers Sign in with Mousse Plus. A newer Plus
 * answers a sign-in page: the browser opens it, the person signs in with email or Google and approves there, and
 * the page hands the code back to the helper on its own, or the person uses Paste code. An older Plus answers only a
 * code; once one has, the card leads with Continue with email and Continue with Google instead, and the browser opens the Plus website with the code (and the email, or Google) in the link's fragment, and the
 * helper waits for the answer. Signed in, it shows the plan, what is used
 * of each allowance and when it resets, Manage in dashboard and Sign out. A self-hosted relay is the quiet alternative.
 */
export function EnginePlusGroup({ status, read }: { status: NetEngineStatus; read: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [email, setEmail] = useState('')
  const [pasting, setPasting] = useState(false)
  const [code, setCode] = useState('')
  const [picking, setPicking] = useState(false)
  const pictureButton = useRef<HTMLButtonElement>(null)
  const plus = status.plus
  const expiresAt = plus?.link?.expiresAt ? plus.link.expiresAt * 1000 : undefined
  const now = useNow(expiresAt !== undefined)
  const pending = !!plus?.link
  const linked = plusLinked(plus)
  // A sign-in that ended or went through leaves no error from its attempts behind.
  useEffect(() => {
    if (!pending || linked) setError('')
  }, [pending, linked])
  // Signing out, or a profile that goes away (signed in to a Plus without profiles), closes the picture picker, so it
  // does not open again by itself.
  const hasProfile = linked && !!plus?.profile
  useEffect(() => {
    if (!hasProfile) setPicking(false)
  }, [hasProfile])
  if (!status.on || !plus?.configured) return null
  // The code stops working at its expiry: the card turns back to sign-in then, without waiting for the helper.
  const expired = expiresAt !== undefined && expiresAt <= now
  const link = expired ? undefined : plus.link

  const call = async <T,>(method: PlatformRequestMethod, params: Record<string, unknown> = {}): Promise<T | undefined> => {
    setBusy(true)
    setError('')
    try {
      return await window.mousse.platformRequest.request<T>(method, params)
    } catch (cause) {
      setError(errorText(cause))
      return undefined
    } finally {
      setBusy(false)
      read()
    }
  }
  const open = (verifyUrl: string, code: string, via?: PlusSignInWay) => {
    const url = plusSignInUrl(verifyUrl, code, via)
    if (url) void window.mousse.providers?.openLoginUrl?.(url)
  }
  /** A newer Plus's sign-in page, opened as Plus gave it: the page asks for the email or Google itself. */
  const openBrowserPage = openPlusPage
  const signIn = async (via?: PlusSignInWay) => {
    setPasting(false)
    setCode('')
    const started = await call<{ userCode: string; verifyUrl: string; browserUrl?: string }>('netEngine.plus.signIn')
    if (started?.browserUrl) {
      typedCodePlus = false
      return openBrowserPage(started.browserUrl)
    }
    if (!started?.verifyUrl) return
    typedCodePlus = true
    signInWays.clear()
    if (via) signInWays.set(started.userCode, via)
    open(started.verifyUrl, started.userCode, via)
  }
  const submitCode = async (event: FormEvent) => {
    event.preventDefault()
    if (!code.trim()) {
      setError('Paste the code the Mousse ID page shows.')
      return
    }
    // A code that did not pass stays in the field, to fix and try again.
    if ((await call('netEngine.plus.code', { code: code.trim() })) !== undefined) setCode('')
  }
  const submitEmail = (event: FormEvent) => {
    event.preventDefault()
    if (!plausibleEmail(email)) {
      setError('Enter your email address.')
      return
    }
    void signIn({ email: email.trim() })
  }

  const errorLine = error && (
    <p role="alert" className="chat-error devices-error">
      {error}
    </p>
  )
  const notices = linked ? plusNotices(plus) : []
  const noticeLines = notices.map((notice) => (
    <p
      key={notice.line}
      className="settings-muted devices-note settings-status-warn"
      role="status"
      title={notice.detail}
    >
      <AlertTriangle size={12} aria-hidden="true" /> {notice.line}
    </p>
  ))

  if (link) typedCodePlus = !link.browserUrl

  if (link?.browserUrl) {
    const browserUrl = link.browserUrl
    return (
      <SettingsGroup anchor="account-mousse-plus" className="account-group plus-signin">
        <SettingsRow
          leading={<Cloud size={18} aria-hidden="true" />}
          title="Finish in your browser…"
          description={
            <span className="engine-plus-link">
              Mousse finishes on its own once you approve. If it doesn't, copy the code the page shows and paste it
              here · {formatCountdown(secondsLeft(link.expiresAt * 1000, now))} left
            </span>
          }
          control={
            <span className="settings-icon-actions">
              <button
                type="button"
                className="settings-icon-btn"
                title="Open the page again"
                aria-label="Open the page again"
                onClick={() => openBrowserPage(browserUrl)}
              >
                <ExternalLink size={14} />
              </button>
              <button
                type="button"
                className="settings-btn"
                disabled={busy}
                aria-expanded={pasting}
                onClick={() => setPasting((open) => !open)}
              >
                Paste code
              </button>
              <button
                type="button"
                className="settings-btn"
                disabled={busy}
                onClick={() => {
                  setPasting(false)
                  void call('netEngine.plus.cancel')
                }}
              >
                Cancel
              </button>
            </span>
          }
        />
        {pasting && (
          <form className="plus-signin-email plus-signin-code" onSubmit={(event) => void submitCode(event)} noValidate>
            <input
              className="settings-input plus-signin-input"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="ABCD-EFGH"
              aria-label="Sign-in code"
              maxLength={64}
              value={code}
              disabled={busy}
              onChange={(event) => {
                setCode(event.target.value)
                if (error) setError('')
              }}
            />
            <button type="submit" className="settings-btn primary plus-signin-btn" disabled={busy}>
              Use code
            </button>
          </form>
        )}
        {plus.codeRejected && !error && (
          <p role="alert" className="chat-error devices-error">
            {PLUS_CODE_REJECTED}
          </p>
        )}
        {errorLine}
      </SettingsGroup>
    )
  }

  if (link) {
    return (
      <SettingsGroup anchor="account-mousse-plus" className="account-group plus-signin">
        <SettingsRow
          leading={<Cloud size={18} aria-hidden="true" />}
          title="Finish in your browser"
          description={
            <span className="engine-plus-link">
              Check that it shows code <code className="engine-plus-code">{link.userCode}</code> ·{' '}
              {formatCountdown(secondsLeft(link.expiresAt * 1000, now))} left
            </span>
          }
          control={
            <span className="settings-icon-actions">
              <button
                type="button"
                className="settings-icon-btn primary"
                title="Open the page again"
                aria-label="Open the page again"
                onClick={() => open(link.verifyUrl, link.userCode, signInWays.get(link.userCode))}
              >
                <ExternalLink size={14} />
              </button>
              <button
                type="button"
                className="settings-icon-btn"
                title="Cancel sign-in"
                aria-label="Cancel sign-in"
                disabled={busy}
                onClick={() => void call('netEngine.plus.cancel')}
              >
                <X size={14} />
              </button>
            </span>
          }
        />
        {errorLine}
      </SettingsGroup>
    )
  }

  const stateWord = plusStateWord(plus)
  if (stateWord) {
    // The Mousse relay's allowance, only while a connection runs through it.
    const relay = plus.relayInUse ? mousseRelayLine(plus) : undefined
    return (
      <SettingsGroup anchor="account-mousse-plus" className="account-group plus-signin">
        <SettingsRow
          leading={<PlusAvatar plus={plus} />}
          title="Mousse ID"
          description={
            <>
              {(plus.profile?.username || plus.linkedAccount) && (
                <span data-plus-account="">
                  Linked to {plus.profile?.username && <strong>{plus.profile.username}</strong>}
                  {plus.profile?.username && plus.linkedAccount && ' · '}
                  {plus.linkedAccount && <HiddenEmail key={plus.linkedAccount} email={plus.linkedAccount} />}
                  {' · '}
                </span>
              )}
              {planLine(plus)} ·{' '}
              <span
                data-plus-state={plus.state}
                className={stateWord.ok ? 'settings-status-ok' : 'settings-status-warn'}
                title={stateWord.detail}
              >
                {stateWord.text}
              </span>
            </>
          }
          control={
            <span className="settings-icon-actions">
              {/* A Plus without profiles (an older server) has no picture to change. */}
              {plus.profile && (
                <button
                  ref={pictureButton}
                  type="button"
                  className="settings-icon-btn"
                  title="Change picture"
                  aria-label="Change picture"
                  aria-expanded={picking}
                  onClick={() => setPicking((open) => !open)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape' || !picking) return
                    event.stopPropagation()
                    setPicking(false)
                  }}
                >
                  <Image size={14} />
                </button>
              )}
              <button
                type="button"
                className="settings-icon-btn"
                title="Refresh"
                aria-label="Refresh"
                disabled={busy}
                onClick={() => {
                  // A picture that failed to load tries again too, here and in the footer.
                  retryPlusPictures()
                  void call('netEngine.plus.refresh')
                }}
              >
                <RefreshCw size={14} />
              </button>
              <button type="button" className="settings-btn" onClick={() => openPlusDashboard(plus)}>
                <ExternalLink size={14} />
                Manage in dashboard
              </button>
              <button
                type="button"
                className="settings-btn"
                disabled={busy}
                onClick={() => void call('netEngine.plus.signOut')}
              >
                <Logout size={14} />
                Sign out
              </button>
            </span>
          }
        >
          {picking && plus.profile && (
            <PlusPicturePicker
              profile={plus.profile}
              onClose={() => {
                setPicking(false)
                pictureButton.current?.focus()
              }}
              read={read}
            />
          )}
        </SettingsRow>
        {status.automaticComputers !== undefined && (
          <SettingsRow
            title="Connect automatically to my other computers"
            description="Computers signed in with your Mousse ID can work here. Bots start off."
            control={
              <Switch
                checked={status.automaticComputers}
                label="Connect automatically to my other computers"
                disabled={busy}
                onChange={(on) => void call('netEngine.account.automaticComputers', { on })}
              />
            }
          />
        )}
        {status.account?.acceptShared !== undefined && (
          <SettingsRow
            title="Accept phone approvals from your other computers"
            control={
              <Switch
                checked={status.account.acceptShared}
                label="Accept phone approvals from your other computers"
                disabled={busy}
                onChange={(on) => void call('netEngine.account.acceptShared', { on })}
              />
            }
          />
        )}
        {relay && (
          <SettingsRow
            indent
            title="Mousse relay"
            control={
              <span data-plus-relay="" className={relay.warn ? 'settings-status-warn' : 'settings-muted'}>
                {relay.line}
              </span>
            }
          />
        )}
        {noticeLines}
        {errorLine}
      </SettingsGroup>
    )
  }

  const result = linkResultText(expired ? 'expired' : plus.linkResult)
  return (
    <SettingsGroup anchor="account-mousse-plus" className="account-group plus-signin">
      <div className="plus-signin-hero">
        <h3 className="plus-signin-title">Sign in to Mousse ID</h3>
        <p className="settings-muted plus-signin-lead">
          Reach your devices from anywhere and add your phone. Free to start.
        </p>
        {typedCodePlus ? (
          <>
            <form className="plus-signin-email" onSubmit={submitEmail} noValidate>
              <input
                className="settings-input plus-signin-input"
                type="email"
                autoComplete="email"
                inputMode="email"
                placeholder="you@example.com"
                aria-label="Email"
                value={email}
                disabled={busy}
                onChange={(event) => {
                  setEmail(event.target.value)
                  if (error) setError('')
                }}
              />
              <button type="submit" className="settings-btn primary plus-signin-btn" disabled={busy}>
                Continue with email
              </button>
            </form>
            <div className="plus-signin-or" aria-hidden="true">
              or
            </div>
            <button
              type="button"
              className="settings-btn plus-signin-btn plus-signin-google"
              disabled={busy}
              onClick={() => void signIn({ provider: 'google' })}
            >
              <img src={googleLogo} alt="" width={14} height={14} />
              Continue with Google
            </button>
          </>
        ) : (
          <button
            type="button"
            className="settings-btn primary plus-signin-btn"
            disabled={busy}
            onClick={() => void signIn()}
          >
            Sign in with Mousse ID
          </button>
        )}
        {result && (
          <p role="status" className="settings-muted plus-signin-result">
            {result}
          </p>
        )}
        {errorLine}
        <button
          type="button"
          className="plus-signin-alt"
          onClick={() => openSettingsSection(OWN_RELAY_SECTION, OWN_RELAY_ANCHOR)}
        >
          Use a self-hosted relay
        </button>
      </div>
    </SettingsGroup>
  )
}

/**
 * Mousse ID with networking off (a fresh install): Sign in shows anyway, and turns networking on first, as the
 * Devices switch does, then starts the sign-in in the browser. The sign-in and its failure live in `useOfflineSignIn`,
 * so they outlast this card, which goes once networking is on (`PlusSignInError` shows the failure then).
 */
export function EnginePlusOffGroup({ read }: { read: () => void }) {
  const busy = useOfflineSignIn((state) => state.busy)
  const signIn = () => {
    void signInTurningNetworkingOn()
      .catch(() => undefined)
      .finally(read)
  }
  return (
    <SettingsGroup anchor="account-mousse-plus" className="account-group plus-signin">
      <SettingsRow
        leading={<Cloud size={18} aria-hidden="true" />}
        title="Mousse ID"
        description="Signing in turns on networking for this computer."
        control={
          <button type="button" className="settings-btn" disabled={busy} onClick={signIn}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        }
      />
    </SettingsGroup>
  )
}

/** A Sign in that turned networking on and then failed: shown under the Mousse ID card, whichever one shows now. */
export function PlusSignInError() {
  const error = useOfflineSignIn((state) => state.error)
  if (!error) return null
  return (
    <p role="alert" className="chat-error plus-signin-error">
      {error}{' '}
      <button type="button" className="engine-text-btn" onClick={clearOfflineSignInError}>
        Dismiss
      </button>
    </p>
  )
}
