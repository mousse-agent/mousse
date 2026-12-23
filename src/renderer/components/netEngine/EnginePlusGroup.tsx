import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ExternalLink } from '../../lib/icons'
import { formatCountdown, secondsLeft } from '../../lib/countdown'
import { plusLinked, type NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_CODE_REJECTED, plusSignInUrl } from '../../../shared/netEngine/plusLink'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { errorText } from '../devices/useDaemonCall'
import { clearOfflineSignInError, openPlusPage, signInTurningNetworkingOn, useOfflineSignIn } from './usePlusAccount'
import { linkResultText, plusStateWord } from './plusRows'
import { PlusAccount } from './PlusAccount'
import { MousseMark } from './page/marks'
import { IconButton } from './page/parts'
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
 * Paste code. Signed in it is the account's bar, which opens as a window (`PlusAccount`).
 */
export function EnginePlusGroup({ status, read }: { status: NetEngineStatus; read: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pasting, setPasting] = useState(false)
  const [code, setCode] = useState('')
  const plus = status.plus
  const expiresAt = plus?.link?.expiresAt ? plus.link.expiresAt * 1000 : undefined
  const now = useNow(expiresAt !== undefined)
  const pending = !!plus?.link
  const linked = plusLinked(plus)
  // A sign-in that ended or went through leaves no error from its attempts behind.
  useEffect(() => {
    if (!pending || linked) setError('')
  }, [pending, linked])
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

  return (
    <>
      <PlusAccount status={status} plus={plus} state={stateWord} busy={busy} call={call} read={read} />
      {errorLine}
    </>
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
