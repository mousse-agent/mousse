import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft } from '../../lib/icons'
import { type JoinSession, useGroupsStore, validName } from '../../stores/groupsStore'
import { Modal } from '../ui/Modal'
import { useGroupJoin } from './useGroupJoin'
import '../../styles/groups.css'

const titles = {
  paste: 'Join Group',
  review: 'Review invitation',
  signIn: 'Sign in to join this Group',
  name: 'Join Group',
  status: 'Join request',
  finished: 'Could not join Group'
}

export function GroupJoinDialog({ session, close }: { session: JoinSession; close: () => void }) {
  const flow = useGroupJoin(session, close)
  const { step, busy, input, preview, pending, error } = flow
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
  useEffect(() => {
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
  return (
    <Modal
      open
      className="group-dialog group-join"
      title={titles[step]}
      keepOnBackdrop
      onClose={flow.dismiss}
      headerStart={
        preview && (
          <button
            className="settings-icon-btn"
            aria-label="Back"
            title="Back"
            onClick={() => flow.back()}
          >
            <ArrowLeft size={16} />
          </button>
        )
      }
      footer={
        <>
          {step === 'paste' && action('Review invitation', flow.review)}
          {step === 'review' && action('Continue', () => flow.confirm())}
          {step === 'signIn' && (
            <>
              <button
                className="settings-btn"
                disabled={disabled}
                onClick={() => flow.confirm(true)}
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
                  Cancel request
                </button>
              )}
              {action(
                pending?.uncertain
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
          <p>Paste an invitation link or code. You can review it offline.</p>
        </>
      )}
      {preview && (
        <>
          <p tabIndex={-1} ref={message}>
            {preview.kind === 'managed' ? (
              <strong>Hosted by Mousse</strong>
            ) : (
              <>
                Private server · <strong dir="ltr">{preview.host}</strong>
              </>
            )}
          </p>
          {step === 'review' && preview.kind === 'standalone' && (
            <p>
              Check this fingerprint with the person who invited you.
              <code dir="ltr">{preview.fingerprint}</code>
            </p>
          )}
          <p>
            People and bots with channel access can read chat.{' '}
            {preview.kind === 'managed' ? 'Mousse' : 'The server operator'} can also read it.
          </p>
          {step === 'review' && (
            <p>Continue to contact {preview.kind === 'managed' ? 'Mousse' : 'this server'}.</p>
          )}
        </>
      )}
      {step === 'signIn' && (
        <>
          <p>Sign in to link this device to your account. You’ll choose a name before joining.</p>
          {secret('Paste code', () => flow.confirm(true))}
        </>
      )}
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
                ? 'The invitation has expired. Check whether your request was approved.'
                : pending.comparison
                  ? 'Waiting for approval'
                  : pending.retry
                    ? 'Your request can be sent again.'
                    : 'Check status to see whether you can open the Group.'}
            </p>
          )}
          {!pending.withdrawalUnconfirmed && !expired && pending.comparison && (
            <p>
              Compare this code with a Group admin through a trusted channel.
              <code dir="ltr">{pending.comparison}</code>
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
    </Modal>
  )
}
