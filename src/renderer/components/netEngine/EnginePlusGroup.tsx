import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { AlertTriangle, ExternalLink, Logout, RefreshCw, Settings } from '../../lib/icons'
import { formatCountdown, secondsLeft } from '../../lib/countdown'
import { plusLinked, type NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_CODE_REJECTED, plusSignInUrl } from '../../../shared/netEngine/plusLink'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { errorText } from '../devices/useDaemonCall'
import { Switch } from '../settings/SettingsRow'
import { clearOfflineSignInError, openPlusDashboard, openPlusPage, signInTurningNetworkingOn, useOfflineSignIn } from './usePlusAccount'
import { HiddenEmail } from '../ui/HiddenEmail'
import { PlusAvatar, retryPlusPictures } from '../profiles/PlusAvatar'
import { accountKeptLine, linkResultText, mousseRelayLine, planLine, plusNotices, plusStateWord } from './plusRows'
import { PlusPicturePicker } from './PlusPicturePicker'
import { MousseMark } from './page/marks'
import { IconButton, PanelRow } from './page/parts'
import './page/devices-page.css'
import './plus-sign-in.css'

/** Ticks once a second while `active`, for the sign-in's countdown. */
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

/** The Mousse ID row every state of the card shares: its mark, one line about it, what can be done, and what opens under it. */
function IdCard({ title = 'Mousse ID', text, actions, children }: { title?: string; text?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section className="dp-id" aria-label="Mousse ID" data-settings-anchor="account-mousse-plus">
      <div className="dp-id-row">
        <MousseMark size={22} />
        <span className="dp-id-text">
          <b>{title}</b>
          {text && <small>{text}</small>}
        </span>
        {actions}
      </div>
      {children}
    </section>
  )
}

const SIGNED_OUT = 'Your devices find each other, without codes'

/**
 * The Mousse ID, one row above the devices. Signed out it offers Sign in, which opens the page Plus answers in the
 * browser: the person approves there, and the page hands the code back to the helper on its own, or the person uses
 * Paste code. Signed in it shows the account and what is left of the Mousse relay, with its settings, the dashboard and
 * Sign out behind one icon each.
 */
export function EnginePlusGroup({ status, read }: { status: NetEngineStatus; read: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pasting, setPasting] = useState(false)
  const [code, setCode] = useState('')
  const [open, setOpen] = useState<'settings' | 'sign_out'>()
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
  useEffect(() => {
    if (!linked) setOpen(undefined)
  }, [linked])
  // Signing out, or a profile that goes away, closes the picture picker, so it does not open again by itself.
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
  /** The sign-in's page: as Plus gave it, or for one that finishes with a code to compare, its page with that code. */
  const openPage = (page: { browserUrl?: string; verifyUrl: string; userCode: string }) => {
    if (page.browserUrl) return openPlusPage(page.browserUrl)
    const url = plusSignInUrl(page.verifyUrl, page.userCode)
    if (url) void window.mousse.providers?.openLoginUrl?.(url)
  }
  const signIn = async () => {
    setPasting(false)
    setCode('')
    const started = await call<{ userCode: string; verifyUrl: string; browserUrl?: string }>('netEngine.plus.signIn')
    if (started?.browserUrl || started?.verifyUrl) openPage(started)
  }
  /** What is left of the old sign-in goes first: a new one can't start beside it. */
  const signInAgain = async () => {
    if ((await call('netEngine.plus.signOut')) !== undefined) await signIn()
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
  const errorLine = error && (
    <p role="alert" className="chat-error dp-id-note">
      {error}
    </p>
  )

  if (link) {
    const left = `${formatCountdown(secondsLeft(link.expiresAt * 1000, now))} left`
    return (
      <IdCard
        title="Finish in your browser"
        text={
          link.browserUrl ? (
            `Mousse goes on by itself once you approve · ${left}`
          ) : (
            <>
              Check that it shows <code>{link.userCode}</code> · {left}
            </>
          )
        }
        actions={
          <span className="dp-actions">
            <IconButton label="Open the page again" onClick={() => openPage(link)}>
              <ExternalLink size={15} />
            </IconButton>
            {link.browserUrl && (
              <button type="button" className="settings-btn" disabled={busy} aria-expanded={pasting} onClick={() => setPasting(!pasting)}>
                Paste code
              </button>
            )}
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
      >
        {pasting && link.browserUrl && (
          <form className="dp-id-form" onSubmit={(event) => void submitCode(event)} noValidate>
            <input
              className="settings-input"
              autoFocus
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
            <button type="submit" className="settings-btn ui-btn-primary" disabled={busy}>
              Use code
            </button>
          </form>
        )}
        {plus.codeRejected && !error && (
          <p role="alert" className="chat-error dp-id-note">
            {PLUS_CODE_REJECTED}
          </p>
        )}
        {errorLine}
      </IdCard>
    )
  }

  const stateWord = plusStateWord(plus)
  if (!stateWord) {
    const result = linkResultText(expired ? 'expired' : plus.linkResult)
    return (
      <IdCard
        text={result ? <span role="status">{result}</span> : SIGNED_OUT}
        actions={
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={() => void signIn()}>
            Sign in
          </button>
        }
      >
        {errorLine}
      </IdCard>
    )
  }

  // Signed in, and what this computer kept of it can't be used any more: its devices wait for one new sign-in.
  if (status.account?.signInAgain)
    return (
      <IdCard
        text={<span className="dp-warn">Sign in once more, and its devices come back</span>}
        actions={
          <button
            type="button"
            className="settings-btn ui-btn-primary"
            disabled={busy}
            onClick={() => void signInAgain()}
          >
            Sign in
          </button>
        }
      >
        {errorLine}
      </IdCard>
    )

  const relay = mousseRelayLine(plus)
  const keptFor = accountKeptLine(status.account, now)
  const byId = status.devices.filter((device) => device.fromAccount || device.automaticComputer).length
  const toggle = (id: 'settings' | 'sign_out') => {
    setPicking(false)
    setOpen(open === id ? undefined : id)
  }
  return (
    <IdCard
      text={
        <>
          {plus.linkedAccount && (
            <span data-plus-account="">
              <HiddenEmail key={plus.linkedAccount} email={plus.linkedAccount} />
              {' · '}
            </span>
          )}
          {!stateWord.ok || !relay ? (
            <span data-plus-state={plus.state} className={stateWord.ok ? undefined : 'dp-warn'} title={stateWord.detail}>
              {stateWord.ok ? planLine(plus) : stateWord.text}
            </span>
          ) : (
            <span data-plus-state={plus.state} data-plus-relay="" className={relay.warn ? 'dp-warn' : undefined} title={planLine(plus)}>
              Mousse relay: {relay.line}
            </span>
          )}
        </>
      }
      actions={
        <span className="dp-icons">
          <IconButton label="Mousse ID settings" open={open === 'settings'} onClick={() => toggle('settings')}>
            <Settings size={15} />
          </IconButton>
          <IconButton label="Open the dashboard" onClick={() => openPlusDashboard(plus)}>
            <ExternalLink size={15} />
          </IconButton>
          <IconButton label="Sign out" open={open === 'sign_out'} onClick={() => toggle('sign_out')}>
            <Logout size={15} />
          </IconButton>
        </span>
      }
    >
      {open === 'sign_out' && (
        <div className="dp-id-ask">
          <p>
            Sign out?{' '}
            <span className="dp-muted">
              {byId > 0
                ? `${byId === 1 ? 'The device' : `The ${byId} devices`} your Mousse ID linked ${byId === 1 ? 'goes' : 'go'} from here until you sign in again.`
                : 'Devices you paired yourself stay.'}
            </span>
          </p>
          <span className="dp-actions">
            <button type="button" className="settings-btn" onClick={() => setOpen(undefined)}>
              Cancel
            </button>
            <button type="button" className="settings-btn danger" disabled={busy} onClick={() => void call('netEngine.plus.signOut')}>
              Sign out
            </button>
          </span>
        </div>
      )}
      {open === 'settings' && (
        <div className="dp-id-settings">
          <div className="dp-panel-grid">
            {status.automaticComputers !== undefined && (
              <PanelRow title="My computers connect by themselves" text="New ones can work on threads here">
                <Switch
                  checked={status.automaticComputers}
                  label="My computers connect by themselves"
                  disabled={busy}
                  onChange={(on) => void call('netEngine.account.automaticComputers', { on })}
                />
              </PanelRow>
            )}
            {status.account?.acceptShared !== undefined && (
              <PanelRow title="One yes for a phone counts everywhere" text="Say yes on one computer, the rest accept it too">
                <Switch
                  checked={status.account.acceptShared}
                  label="One yes for a phone counts everywhere"
                  disabled={busy}
                  onChange={(on) => void call('netEngine.account.acceptShared', { on })}
                />
              </PanelRow>
            )}
            {plus.profile && (
              <PanelRow title={plus.profile.username || 'Your picture'} text="Shown beside your account">
                <button
                  ref={pictureButton}
                  type="button"
                  className="dp-id-picture"
                  title="Change picture"
                  aria-label="Change picture"
                  aria-expanded={picking}
                  onClick={() => setPicking(!picking)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape' || !picking) return
                    event.stopPropagation()
                    setPicking(false)
                  }}
                >
                  <PlusAvatar plus={plus} />
                </button>
              </PanelRow>
            )}
            <PanelRow title="Plan" text={planLine(plus)}>
              <IconButton
                label="Refresh"
                disabled={busy}
                onClick={() => {
                  // A picture that failed to load tries again too, here and in the footer.
                  retryPlusPictures()
                  void call('netEngine.plus.refresh')
                }}
              >
                <RefreshCw size={14} />
              </IconButton>
            </PanelRow>
          </div>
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
        </div>
      )}
      {keptFor && <p className="dp-id-note dp-muted">{keptFor}</p>}
      {plusNotices(plus).map((notice) => (
        <p key={notice.line} className="dp-id-note dp-warn" role="status" title={notice.detail}>
          <AlertTriangle size={12} aria-hidden="true" /> {notice.line}
        </p>
      ))}
      {errorLine}
    </IdCard>
  )
}

/**
 * Mousse ID with networking off (a fresh install): Sign in shows anyway, and turns networking on first, then starts
 * the sign-in in the browser. The sign-in and its failure live in `useOfflineSignIn`, so they outlast this card, which
 * goes once networking is on (`PlusSignInError` shows the failure then).
 */
export function EnginePlusOffGroup({ read }: { read: () => void }) {
  const busy = useOfflineSignIn((state) => state.busy)
  const signIn = () => {
    void signInTurningNetworkingOn()
      .catch(() => undefined)
      .finally(read)
  }
  return (
    <IdCard
      text="Signing in turns networking on"
      actions={
        <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={signIn}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      }
    />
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
