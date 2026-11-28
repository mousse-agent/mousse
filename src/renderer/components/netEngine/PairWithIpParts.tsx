import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import {
  directCode,
  groupedId,
  type NetEngineApproval,
  type NetEngineDirectInvite,
  type NetEngineDirectJoin,
  type NetEngineStatus
} from '../../../shared/netEngine/local'
import { DelayedLoader } from '../ui/DelayedLoader'
import { useDaemonCall } from '../devices/useDaemonCall'
import { AllowPrompt } from './AllowPrompt'
import { clock, toMs, useNow } from './pairingParts'
import { JoinedLine } from './SendLinkParts'

/** A way Pair with IP can show an address for: the same network or the tailnet. */
export type DirectWay = 'lan' | 'tailnet'

const tries = (left: number): string => (left === 1 ? '1 try left' : `${left} tries left`)

/**
 * What the joiner's dialog says when a Pair with IP join ends, by the helper's code (pair-with-IP design §4, "The
 * flow"). One short line each; the same for every way an invitation can be missing, as the host answers on purpose.
 */
export function directJoinText(error: string, attemptsLeft?: number): string {
  const left = attemptsLeft === undefined ? '' : ` ${tries(attemptsLeft)}.`
  switch (error) {
    case 'unreachable':
      return 'Can’t reach that address.'
    case 'not_mousse':
      return 'Can’t reach Mousse at that address.'
    case 'bad_address':
      return 'Mousse doesn’t connect to that address.'
    case 'own_device':
      return 'That address is this computer.'
    case 'bad_code':
      return 'Type the 12-character code.'
    case 'invitation_invalid':
      return 'No open invitation at that address. Check the address and code, or ask for a new code.'
    case 'pairing_failed':
      return `That code didn’t work.${left}`
    case 'not_received':
      return `The connection dropped before the code arrived. Connect again.${left}`
    case 'attempts_exhausted':
      return 'No tries left. Ask for a new code.'
    case 'needs_update':
      return 'That computer needs a Mousse update.'
    case 'busy':
      return 'That computer is busy. Try again.'
    case 'declined':
      return 'That computer didn’t allow it.'
    case 'cancelled':
      return 'Cancelled.'
    case 'paused':
      return 'Networking is paused. Try again once it resumes.'
    case 'settled':
      return 'This pairing finished another way.'
    case 'removed':
      return 'Removed while pairing.'
    case 'store_failed':
      return 'Couldn’t save the pairing. Try again.'
    case 'bad_name':
      return 'This computer’s name can’t be sent. Rename it and try again.'
    case 'unsupported':
    case 'not_supported':
      return 'Update networking to pair with an IP address.'
    case 'deadline_exceeded':
      return 'It took too long. Try again.'
    default:
      return 'Couldn’t pair. Try again.'
  }
}

/** The request to show for an invitation: one already allowed (its device is on its way back), else the first. */
const requestOf = (status: NetEngineStatus | undefined, invitation: string): NetEngineApproval | undefined => {
  const mine = status?.approvals.filter((item) => item.invitation === invitation) ?? []
  return mine.find((item) => item.decision === 'allowed') ?? mine[0]
}

/**
 * Let a device in → Pair with IP: the address (other addresses under it), the code in groups, "Expires in m:ss · N
 * tries left" and Cancel; then the Allow prompt with the device's short id, and "Waiting for <name> to reconnect"
 * for a device allowed while away. An invitation this computer shows already (the window was closed and opened
 * again) is shown instead of a new one.
 */
export function DirectInvitePanel({
  status,
  way,
  adopt,
  onInvitation,
  onAnswering
}: {
  status: NetEngineStatus | undefined
  way: DirectWay
  /** An invitation this computer showed already when the dialog opened: shown again instead of a new one. */
  adopt?: string
  /** The invitation the dialog ends on close, or undefined when closing must leave it open (its device was allowed). */
  onInvitation: (invitation: string | undefined) => void
  /** A device's request shows (or it was let in): the dialog shows nothing else with it. */
  onAnswering?: (answering: boolean) => void
}) {
  const { busy, error, setError, call } = useDaemonCall()
  const [made, setMade] = useState<NetEngineDirectInvite>()
  const [cancelled, setCancelled] = useState(false)
  const [round, setRound] = useState(0)
  const [others, setOthers] = useState(false)
  const onInvitationRef = useRef(onInvitation)
  onInvitationRef.current = onInvitation
  const statusRef = useRef(status)
  statusRef.current = status

  useEffect(() => {
    let live = true
    setMade(undefined)
    setCancelled(false)
    // The one this computer showed when the dialog opened (closed and opened again), else a new one.
    const open =
      adopt && round === 0
        ? statusRef.current?.directs?.find(
            (item) => item.invitation === adopt && item.way === way && !item.ended && !item.enrolled
          )
        : undefined
    if (open) {
      setMade(open)
      return
    }
    void call<NetEngineDirectInvite>('netEngine.invite', { kind: 'direct', way }).then((answer) => {
      if (answer && live) setMade(answer.value)
    })
    return () => {
      live = false
    }
  }, [way, round, adopt, call])

  const shown = made && (status?.directs?.find((item) => item.invitation === made.invitation) ?? made)
  const approval = shown ? requestOf(status, shown.invitation) : undefined
  const waitingBack = approval?.decision === 'allowed'
  const expiresAt = shown?.expiresAt === undefined ? undefined : toMs(shown.expiresAt)
  const now = useNow(expiresAt)
  const expired = !!shown && expiresAt !== undefined && now >= expiresAt && !approval

  // Closing ends the invitation, unless its device was allowed and comes back by itself.
  useEffect(() => {
    onInvitationRef.current(shown && !cancelled && !waitingBack ? shown.invitation : undefined)
  }, [shown?.invitation, cancelled, waitingBack])
  const answering = !!approval || !!shown?.enrolled
  const onAnsweringRef = useRef(onAnswering)
  onAnsweringRef.current = onAnswering
  useEffect(() => onAnsweringRef.current?.(answering), [answering])
  useEffect(() => () => onAnsweringRef.current?.(false), [])

  const answer = async (yes: boolean, access?: AccessPresetFields) => {
    if (!approval) return
    setError('')
    await call('netEngine.approve', { request: approval.request, yes, ...(yes && access ? { access } : {}) })
  }
  const cancel = async () => {
    if (!shown) return
    if (await call('netEngine.invite.cancel', { invitation: shown.invitation })) setCancelled(true)
  }
  const again = () => setRound((value) => value + 1)
  const newCode = (line: string) => (
    <div className="engine-link-ended" role="group" aria-label="Code ended">
      <p role="status">{line}</p>
      <button type="button" className="settings-btn" disabled={busy} onClick={again}>
        New code
      </button>
    </div>
  )

  if (error && !shown)
    return (
      <p role="alert" className="chat-error">
        {error}
      </p>
    )
  if (!shown)
    return (
      <div className="engine-qr engine-preparing">
        <DelayedLoader label="Making a code" />
      </div>
    )
  if (shown.enrolled) {
    const joined = shown.enrolled.node && status?.devices.find((device) => device.node === shown.enrolled!.node)
    return joined ? (
      <JoinedLine device={joined} />
    ) : (
      <p role="status" className="settings-muted">
        Letting {shown.enrolled.name} in…
      </p>
    )
  }
  if (cancelled) return newCode('Code cancelled.')
  if (approval?.decision === 'allowed') {
    const line =
      approval.state === 'away'
        ? `Waiting for ${approval.name || 'the device'} to reconnect`
        : `Letting ${approval.name || 'the device'} in…`
    return (
      <div className="engine-direct-progress">
        <p className="engine-direct-step" role="status">
          <DelayedLoader label={line} size="small" delayMs={0} />
          <span>{line}</span>
        </p>
        {approval.device && (
          <p className="settings-muted" title="The id the other computer shows">
            Device <span className="engine-device-id">{groupedId(approval.device)}</span>
          </p>
        )}
        {error && (
          <p role="alert" className="chat-error">
            {error}
          </p>
        )}
        <div className="devices-dialog-actions">
          <button
            type="button"
            className="settings-btn"
            disabled={busy}
            title="Ends the code; the device isn't let in"
            onClick={() => void cancel()}
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }
  if (approval)
    return (
      <>
        <AllowPrompt
          approval={approval}
          busy={busy}
          line={approval.state === 'away' ? `${approval.name || 'It'} is reconnecting.` : undefined}
          onAnswer={(yes, access) => void answer(yes, access)}
        />
        {error && (
          <p role="alert" className="chat-error">
            {error}
          </p>
        )}
      </>
    )
  if (shown.ended === 'attempts_exhausted') return newCode('No tries left. This code no longer works.')
  if (shown.ended || expired) return newCode('This code no longer works.')

  return (
    <div className="engine-direct">
      <p className="engine-direct-address" aria-label="Address">
        {shown.address}
      </p>
      {shown.addresses.length > 0 &&
        (others ? (
          <ul className="engine-direct-others" aria-label="Other addresses">
            {shown.addresses.map((address) => (
              <li key={address} className="settings-muted">
                {address}
              </li>
            ))}
          </ul>
        ) : (
          <button type="button" className="engine-text-btn" onClick={() => setOthers(true)}>
            Other addresses
          </button>
        ))}
      <p
        className="engine-link-code engine-direct-code"
        aria-label="Code"
        title="Read it to the other computer. It works for one device."
      >
        {shown.code}
      </p>
      <p className="settings-muted engine-code-line" role="timer">
        {expiresAt !== undefined ? `Expires in ${clock(expiresAt - now)} · ` : ''}
        {tries(shown.attemptsLeft)}
      </p>
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      <div className="devices-dialog-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={() => void cancel()}>
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Where a running join is, in one line. */
function stepLine(running: NetEngineDirectJoin): string {
  const where = running.address ?? 'the other computer'
  switch (running.step) {
    case 'checking_code':
      return 'Checking the code…'
    case 'awaiting_approval':
      return `Waiting for Allow on ${where}`
    case 'reconnecting':
      return `Reconnecting to ${where}…`
    default:
      return `Connecting to ${where}…`
  }
}

/**
 * Use another computer → Pair with IP: Address and Code in ordinary fields, then Connect. While it runs, its step
 * and Cancel; while it waits for Allow, this computer's short id to compare. How it ended is one line under the
 * fields, which keep what was typed so one wrong character can be fixed. The code lives only in this panel's state:
 * it goes when the dialog closes.
 */
export function DirectJoinPanel({
  status,
  onJoined
}: {
  status: NetEngineStatus | undefined
  onJoined: () => void
}) {
  const { busy, error, setError, call } = useDaemonCall()
  const addressId = useId()
  const codeId = useId()
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [join, setJoin] = useState<string>()
  // A join still running from an earlier window is shown, not started again.
  const adopted = status?.directJoins?.find((item) => !item.done && !item.error)
  const id = join ?? adopted?.join
  const running = id ? status?.directJoins?.find((item) => item.join === id) : undefined
  const canonical = directCode(code)
  const onJoinedRef = useRef(onJoined)
  onJoinedRef.current = onJoined

  useEffect(() => {
    if (!running?.done) return
    void window.mousse.platformRequest
      .request('netEngine.join.direct.dismiss', { join: running.join })
      .catch(() => undefined)
    onJoinedRef.current()
  }, [running?.done, running?.join])

  const connect = async (event: FormEvent) => {
    event.preventDefault()
    if (!canonical || !address.trim()) return
    setError('')
    // The last outcome was shown: it goes before the next try.
    if (running && (running.error || running.done))
      void window.mousse.platformRequest
        .request('netEngine.join.direct.dismiss', { join: running.join })
        .catch(() => undefined)
    const answer = await call<{ join: string }>('netEngine.join.direct', { address: address.trim(), code: canonical })
    if (answer) setJoin(answer.value.join)
  }
  const cancel = async () => {
    if (running) await call('netEngine.join.direct.cancel', { join: running.join })
  }

  if (running && !running.done && !running.error)
    return (
      <div className="engine-direct-progress">
        <p className="engine-direct-step">
          <DelayedLoader label={stepLine(running)} size="small" delayMs={0} />
          <span>{stepLine(running)}</span>
        </p>
        {running.step === 'awaiting_approval' && running.shortId && (
          <p className="settings-muted" title="The other computer shows the same id with Allow">
            This computer: <span className="engine-device-id">{groupedId(running.shortId)}</span>
          </p>
        )}
        {error && (
          <p role="alert" className="chat-error">
            {error}
          </p>
        )}
        <div className="devices-dialog-actions">
          <button
            type="button"
            className="settings-btn"
            disabled={busy || running.cancelling || !running.flow}
            onClick={() => void cancel()}
          >
            Cancel
          </button>
        </div>
      </div>
    )

  const ended = running?.error ? directJoinText(running.error, running.attemptsLeft) : ''
  return (
    <form className="engine-pair-form" onSubmit={(event) => void connect(event)}>
      <label className="engine-field-label" htmlFor={addressId}>
        Address
      </label>
      <input
        id={addressId}
        className="settings-input"
        value={address}
        placeholder="192.168.1.20:47100"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setAddress(event.target.value)}
      />
      <label className="engine-field-label" htmlFor={codeId}>
        Code
      </label>
      <input
        id={codeId}
        className="settings-input engine-direct-code-input"
        value={code}
        placeholder="XXXX-XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        onChange={(event) => setCode(event.target.value)}
      />
      {(ended || error) && (
        <p role="alert" className="chat-error">
          {ended || error}
        </p>
      )}
      <div className="engine-pair-foot">
        <span className="engine-hint">On the other computer, choose Let a device in.</span>
        <button
          type="submit"
          className="settings-btn ui-btn-primary"
          disabled={busy || !canonical || !address.trim()}
          title={canonical ? undefined : 'Type the 12-character code'}
        >
          Connect
        </button>
      </div>
    </form>
  )
}
