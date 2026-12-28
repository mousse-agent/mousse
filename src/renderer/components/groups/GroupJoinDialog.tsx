import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { plusLinked, type NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_CODE_REJECTED, plusSignInUrl } from '../../../shared/netEngine/plusLink'
import { Server, Users } from '../../lib/icons'
import { useGroupsNetworking } from '../../stores/groupsNetworking'
import { type JoinSession, useGroupsStore, validName } from '../../stores/groupsStore'
import { linkResultText } from '../netEngine/plusRows'
import { openPlusPage, plusWhenOn, startPlusSignIn } from '../netEngine/usePlusAccount'
import { GroupFact, GroupPane } from './GroupPane'
import { grouped, trustRefused } from './groupReview'
import { ServerToTrust } from './ServerToTrust'
import { useGroupJoin } from './useGroupJoin'
import '../../styles/groups.css'

const titles = {
  paste: undefined,
  review: 'Review invitation',
  trust: 'Trust this server?',
  signIn: 'Sign in to join this Group',
  name: 'Choose your name',
  status: undefined,
  finished: 'Could not join Group'
}

/** No client profile yet: sign in before asking for anything the client needs to preview. */
export function StartHostedJoin({ signedIn, engine }: { signedIn: boolean; engine?: NetEngineStatus }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const plus = engine?.plus
  const link = plus?.link
  // The account can be linked while MMS is still preparing the first chat profile.
  const settingUp = plusLinked(plus)
  // A replacement link must never inherit a code for the previous request.
  useLayoutEffect(() => {
    if (input.current) input.current.value = ''
    setError('')
  }, [link?.browserUrl, link?.userCode])
  const signIn = async (paste = false) => {
    if (busy || settingUp) return
    const code = input.current?.value.trim()
    if (input.current) input.current.value = ''
    if (paste && !code) {
      input.current?.focus()
      return setError('Paste the code from the Mousse ID page.')
    }
    setBusy(true)
    setError('')
    try {
      if (paste) await window.mousse.platformRequest.request('netEngine.plus.code', { code })
      else if (link) {
        const url = link.browserUrl || plusSignInUrl(link.verifyUrl, link.userCode)
        if (url) openPlusPage(url)
      } else await startPlusSignIn()
    } catch {
      setError(paste ? PLUS_CODE_REJECTED : 'Sign-in unavailable. Try again.')
    } finally {
      setBusy(false)
    }
  }
  if (signedIn) {
    return (
      <GroupPane title={titles.finished} footer={null}>
        <p role="alert">Joining isn’t available yet. Check your connection and restart Mousse.</p>
      </GroupPane>
    )
  }
  const failure = error || (link ? plus?.codeRejected && PLUS_CODE_REJECTED : linkResultText(plus?.linkResult))
  return (
    <GroupPane
      title={titles.signIn}
      footer={
        <>
          {link && (
            <button className="settings-btn" disabled={busy || settingUp} onClick={() => void signIn(true)}>
              Use code
            </button>
          )}
          <button className="settings-btn ui-btn-primary" disabled={busy || settingUp} onClick={() => void signIn()}>
            Continue in browser
          </button>
        </>
      }
    >
      <p>Sign in to link this device to your account. Then you can review your invitation.</p>
      {settingUp && <p role="status">Getting Groups ready…</p>}
      {link && (
        <>
          <p role="status">Finish signing in to continue.</p>
          <label>
            Paste code
            <input
              ref={input}
              aria-label="Paste code"
              type="password"
              autoComplete="off"
              spellCheck={false}
              readOnly={busy}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                event.preventDefault()
                if (!event.repeat) void signIn(true)
              }}
            />
          </label>
        </>
      )}
      {!settingUp && failure && <p role="alert">{failure}</p>}
    </GroupPane>
  )
}

/** The Join side of the Create or join dialog. */
export function GroupJoinPane({ session, close, shown, engine }: {
  session: JoinSession
  close: () => void
  shown: boolean
  engine?: NetEngineStatus
}) {
  const flow = useGroupJoin(session, close, shown, engine)
  const { step, busy, input, preview, server, pending, error } = flow
  const trust = preview?.kind === 'standalone' ? preview.trust : undefined
  // The link adds this computer to somebody who is in the Group: nobody new joins, and only they approve it.
  const device = (preview?.kind === 'standalone' && !!preview.device) || !!pending?.device
  const turnOn = preview?.kind === 'managed' && plusWhenOn(engine)
  const turning = useGroupsNetworking((s) => s.busy)
  const online = useGroupsStore((s) => s.online)
  const [name, setName] = useState('')
  const [now, setNow] = useState(Date.now)
  const field = useRef<HTMLInputElement>(null)
  const message = useRef<HTMLParagraphElement>(null)
  const privateField = useCallback(
    (node: HTMLInputElement | null) => {
      if (input.current) input.current.value = ''
      input.current = node
    },
    [input]
  )
  const wait = (pending?.retryAt ?? 0) > now
  const cancelWait = (pending?.cancelRetryAt ?? 0) > now
  const expired = !!pending && pending.expires <= now
  const disabled = busy || (!online && step !== 'paste')
  const valid = validName(name, false)
  const previous = useRef(step)
  useEffect(() => {
    // The dialog places the focus as it opens, and remembers where it was. Later steps move it on; while the other
    // side is on screen this one is hidden and takes nothing.
    if (previous.current === step) return
    previous.current = step
    if (step === 'paste') setName('')
    ;(input.current ?? field.current ?? message.current)?.focus()
  }, [step, input])
  useEffect(() => {
    if (!pending) return
    const next = Math.min(
      wait ? pending.retryAt! : Infinity,
      cancelWait ? pending.cancelRetryAt! : Infinity,
      expired ? Infinity : pending.expires
    )
    if (!Number.isFinite(next)) return
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(86400000, Math.max(0, next - Date.now()))
    )
    return () => clearTimeout(timer)
  }, [pending, now, expired, wait, cancelWait])
  function enter(event: KeyboardEvent<HTMLInputElement>, action: () => void) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (!disabled && !event.repeat) action()
  }
  const action = (label: string, click: () => void, blocked = disabled) => (
    <button
      type="button"
      className="settings-btn ui-btn-primary"
      disabled={blocked}
      onClick={click}
    >
      {label}
    </button>
  )
  const secret = (label: string, send: () => void) => (
    <label key={label}>
      {label}
      <input
        ref={privateField}
        aria-label={label}
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={step === 'paste' ? 'mousse://spaces/join#msj2_… or msj2_…' : undefined}
        readOnly={busy}
        onKeyDown={(e) => enter(e, send)}
        onPaste={(e) => {
          // Single-line inputs silently remove newlines. Never turn a malformed
          // paste into a different, valid invitation.
          if (step === 'paste' && /[\r\n]/.test(e.clipboardData.getData('text'))) {
            e.preventDefault()
            flow.back('Paste the invitation on one line.')
          }
        }}
      />
    </label>
  )
  const operator = preview?.kind === 'managed' ? 'Mousse' : 'The server operator'
  const readers = (
    <GroupFact icon={Users}>
      People and bots with channel access can read chat. {operator} can also read it.
    </GroupFact>
  )
  const host = preview && (
    <p tabIndex={-1} ref={message}>
      {preview.kind === 'managed' ? (
        <strong>Hosted by Mousse</strong>
      ) : (
        <>
          Private server · <strong dir="ltr">{preview.host}</strong>
        </>
      )}
    </p>
  )
  const about = {
    paste: (
      <>
        <GroupFact icon={Server}>You’ll see who hosts the Group before you join.</GroupFact>
        {readers}
      </>
    ),
    review: undefined,
    trust: undefined,
    signIn: (
      <>
        <p>Sign in to link this device to your account. You’ll choose a name before joining.</p>
        {host}
        {readers}
      </>
    ),
    name: (
      <>
        {host}
        {readers}
      </>
    ),
    status: undefined,
    finished: undefined
  }
  return (
    <GroupPane
      title={device && step === 'review' ? 'Review device link' : titles[step]}
      onBack={preview && (() => flow.back())}
      about={about[step]}
      footer={
        <>
          {step === 'paste' && action('Review invitation', flow.review)}
          {step === 'review' && trust !== 'changed' && action(
            turnOn ? 'Connect to Mousse' : 'Continue',
            () => flow.confirm(),
            disabled || (preview?.kind === 'managed' && turning)
          )}
          {step === 'trust' && action('Trust server', () => flow.confirm('trust'))}
          {step === 'signIn' && (
            <>
              <button
                className="settings-btn"
                disabled={disabled}
                onClick={flow.submitCode}
              >
                Use code
              </button>
              {action('Continue in browser', () => flow.confirm())}
            </>
          )}
          {step === 'name' && action('Join', () => flow.join(name), disabled || !valid)}
          {step === 'status' && (
            <>
              {/* The client cannot find an uncertain request, so it cannot withdraw it yet. */}
              {!pending?.uncertain && (
                <button
                  className="settings-btn"
                  disabled={disabled || cancelWait}
                  onClick={flow.cancel}
                >
                  {device ? 'Stop waiting' : 'Cancel request'}
                </button>
              )}
              {action(
                pending?.uncertain || (device && expired)
                  ? 'Check again'
                  : pending?.retry && !expired
                    ? 'Apply again'
                    : 'Check status',
                flow.check,
                disabled || wait
              )}
            </>
          )}
          {step === 'finished' && action('Done', flow.dismiss, false)}
        </>
      }
    >
      {step === 'paste' && (
        <>
          {secret('Group invitation', flow.review)}
          <p>Paste an invitation link or code, or a device link from your other device. You can review it offline.</p>
        </>
      )}
      {step === 'review' && preview && (
        <>
          {host}
          {preview.kind === 'standalone' && (
            <p>
              {trust === 'changed'
                ? 'This is the fingerprint in the invitation. You trusted another one for this server.'
                : device
                  ? 'Check this fingerprint with the one your other device shows.'
                  : 'Check this fingerprint with the person who invited you.'}
              <code dir="ltr">{preview.fingerprint}</code>
            </p>
          )}
          {trust === 'changed' ? <p role="alert">{trustRefused('changed')}</p> : readers}
          {trust === 'changed' ? null : trust === 'new' ? (
            <p>You haven’t used this server before. Continue to ask it who it is. Nothing is saved yet.</p>
          ) : device ? (
            <p>Continue to ask to add this computer. You approve it on your other device.</p>
          ) : turnOn ? (
            <p>Connecting also lets devices you’ve paired reach this computer.</p>
          ) : (
            <p>Continue to contact {preview.kind === 'managed' ? 'Mousse' : 'this server'}.</p>
          )}
        </>
      )}
      {step === 'trust' && server && <ServerToTrust server={server} message={message} from={device ? 'your other device' : 'the person who invited you'} />}
      {flow.waiting && <p role="status">Finish signing in to continue.</p>}
      {step === 'signIn' && secret('Paste code', flow.submitCode)}
      {step === 'name' && (
        <>
          <label>
            Display name
            <input
              ref={field}
              aria-label="Display name"
              value={name}
              readOnly={busy}
              aria-invalid={!!name && !valid}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) =>
                enter(e, () => {
                  if (valid) void flow.join(name)
                })
              }
            />
          </label>
          {name && !valid && (
            <p role="alert">Enter a name with 1–120 characters and no control characters.</p>
          )}
        </>
      )}
      {step === 'status' && pending && (
        <>
          {pending.withdrawalUnconfirmed ? (
            <p ref={message} tabIndex={-1} role={busy || error ? 'status' : 'alert'}>
              {busy
                ? 'Confirming your request…'
                : 'Cancellation is unconfirmed. Check status to see if your request was approved.'}
            </p>
          ) : (
            <p ref={message} tabIndex={-1} role="status">
              {pending.uncertain
                ? 'Your request may be waiting for approval. It cannot be withdrawn yet. Check again later.'
                : expired
                ? device
                  ? 'This code has run out. Check again to get a new one.'
                  : 'The invitation has expired. Check whether your request was approved.'
                : pending.comparison
                  ? 'Waiting for approval'
                  : pending.retry
                    ? 'Your request can be sent again.'
                    : 'Check status to see whether you can open the Group.'}
            </p>
          )}
          {!pending.withdrawalUnconfirmed && !expired && pending.comparison && (
            <p>
              {device
                ? 'On your other device, open this Group’s settings and check requests. Add this computer only if the code is the same.'
                : 'Compare this code with a Group admin through a trusted channel.'}
              <code dir="ltr">{device ? grouped(pending.comparison) : pending.comparison}</code>
            </p>
          )}
          {wait && <p>Check status after {new Date(pending.retryAt!).toLocaleTimeString()}.</p>}
          {cancelWait && (
            <p>Try cancelling after {new Date(pending.cancelRetryAt!).toLocaleTimeString()}.</p>
          )}
        </>
      )}
      {error && (
        <p role="alert" ref={step === 'finished' ? message : undefined} tabIndex={-1}>
          {error}
        </p>
      )}
      {busy ? (
        <p role="status">Working…</p>
      ) : (
        !online &&
        step !== 'paste' &&
        step !== 'finished' && <p role="status">Reconnect to continue.</p>
      )}
    </GroupPane>
  )
}
