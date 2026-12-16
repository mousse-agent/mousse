import { isInviteApproval } from '../../../shared/netEngine/local'
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import {
  DIRECT_NAMES_FEATURE,
  directAddress,
  directCode,
  groupedId,
  isDirectName,
  splitDirectAddress,
  type NetEngineApproval,
  type NetEngineDirectInvite,
  type NetEngineDirectJoin,
  type NetEngineStatus
} from '../../../shared/netEngine/local'
import { DelayedLoader } from '../ui/DelayedLoader'
import { errorText, useDaemonCall } from '../devices/useDaemonCall'
import { useShownInDialog } from './ActiveInvites'
import { RequestAllow } from './RequestAllow'
import { NEEDS_UPDATE_LINE, needsUpdateHint } from './engineRows'
import { CheckIcon, ChoiceRow, clock, toMs, useNow, type TakeInvite } from './pairingParts'
import { JoinedLine } from './SendLinkParts'
import { hasFeatures } from './ways'

/** A way Pair with IP can show an address for: the same network or the tailnet. */
export type DirectWay = 'lan' | 'tailnet'

const tries = (left: number): string => (left === 1 ? '1 try left' : `${left} tries left`)

/** Why a computer name may not work where its IP does: shown on the host's name, not as a sentence. */
const NAME_TIP = 'Finding a computer by name depends on the other computer’s network. If the name doesn’t work, use the IP.'

/**
 * What the joiner's dialog says when a Pair with IP join ends, by the helper's code (pair-with-IP design §4, "The
 * flow"). One short line each; the same for every way an invitation can be missing, as the host answers on purpose.
 * `name`: the computer name typed, when one was: a name that can't be found or reached says to try its IP.
 */
export function directJoinText(error: string, attemptsLeft?: number, name?: string): string {
  const left = attemptsLeft === undefined ? '' : ` ${tries(attemptsLeft)}.`
  if (name)
    switch (error) {
      case 'not_found':
        return `Can’t find ${name}. Try its IP.`
      case 'unreachable':
      case 'not_mousse':
        return `Can’t reach ${name}. Try its IP.`
      case 'bad_address':
        return `Mousse doesn’t connect to ${name}. Try its IP.`
    }
  switch (error) {
    case 'not_found':
      return 'Can’t find that computer. Try its IP.'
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
    case 'connection_lost':
    case 'peer_offline':
      return 'Networking stopped before it finished. Connect again.'
    case 'deadline_exceeded':
      return 'It took too long. Try again.'
    default:
      return 'Couldn’t pair. Try again.'
  }
}

/** The requests on an invitation: one already allowed (its device is on its way back), and those still to answer. */
const requestsOf = (status: NetEngineStatus | undefined, invitation: string) => {
  const mine = status?.approvals.filter(isInviteApproval).filter((item) => item.invitation === invitation) ?? []
  return {
    allowed: mine.find((item) => item.decision === 'allowed'),
    pending: mine.filter((item) => item.decision !== 'allowed')
  }
}

/** A Pair with IP code as the panel holds it: `lost` when an open one's code could not be had again. */
type HeldDirect = NetEngineDirectInvite & { lost?: boolean }

/**
 * Let a device in → Pair with IP: the address (other addresses under it), the code in groups, "Expires in m:ss · N
 * tries left" and Cancel; then the Allow prompt with the device's short id (one device picked by name and id when
 * several passed the code), "Waiting for <name> to reconnect" for a device allowed while away, and "Letting <name>
 * in…" until its grant commits. The code comes only in the reply that made the invitation; the open one this
 * computer made for the way already (another tab and back, or the dialog closed and opened again) is shown again,
 * its code asked for by id. Nothing ends when the panel goes: the code stays open until used, expired or cancelled.
 */
export function DirectInvitePanel({
  status,
  way,
  take,
  onAnswering
}: {
  status: NetEngineStatus | undefined
  way: DirectWay
  /** The dialog's keeper: the same code again after a tab switch, even one still being made. */
  take?: TakeInvite
  /** A device's request shows (or it was let in): the dialog shows nothing else with it. */
  onAnswering?: (answering: boolean) => void
}) {
  const { busy, error, setError, call } = useDaemonCall()
  const [made, setMade] = useState<NetEngineDirectInvite>()
  const [code, setCode] = useState('')
  const [making, setMaking] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [round, setRound] = useState(0)
  const [others, setOthers] = useState(false)
  const [picked, setPicked] = useState<string>()
  // The level picked for each request, kept here so switching between devices keeps each one's pick.
  const [levels, setLevels] = useState<Record<string, AccessPresetFields>>({})
  const [codeLost, setCodeLost] = useState(false)
  // Back on a code that ended while this tab was away: it says so, and makes another only on New code.
  const [endedBefore] = useState(() => !!take?.ended?.(`ip:${way}`))
  const statusRef = useRef(status)
  statusRef.current = status

  useEffect(() => {
    if (endedBefore && round === 0) return
    let live = true
    setMade(undefined)
    setCode('')
    setCodeLost(false)
    setCancelled(false)
    setError('')
    // The open one this computer made for this way, else a new one; New code (a later round) always makes one.
    const make = async (): Promise<HeldDirect> => {
      const open =
        round === 0
          ? statusRef.current?.directs?.find(
              (item) =>
                item.way === way &&
                !item.ended &&
                !item.enrolled &&
                (item.expiresAt === undefined || toMs(item.expiresAt) > Date.now())
            )
          : undefined
      if (!open)
        return window.mousse.platformRequest.request<NetEngineDirectInvite>('netEngine.invite', { kind: 'direct', way })
      const answer = await window.mousse.platformRequest
        .request<{ code: string | null }>('netEngine.invite.code', { invitation: open.invitation })
        .catch(() => undefined)
      return answer?.code ? { ...open, code: answer.code } : { ...open, lost: true }
    }
    setMaking(true)
    void (take ? take(`ip:${way}`, make, round > 0) : make()).then(
      (answer) => {
        if (!live) return
        setMade(answer)
        setCode(answer.code ?? '')
        setCodeLost(!!answer.lost)
        setMaking(false)
      },
      (cause) => {
        if (!live) return
        setError(errorText(cause))
        setMaking(false)
      }
    )
    return () => {
      live = false
    }
  }, [way, round, take, setError, endedBefore])

  const listedNow = made && status?.directs?.find((item) => item.invitation === made.invitation)
  // Once the status listed it, its going away is final (revoked); before that, the reply stands in for it.
  const [listedOnce, setListedOnce] = useState<string>()
  useEffect(() => {
    if (listedNow) setListedOnce(listedNow.invitation)
  }, [listedNow])
  const revoked = !!made && !listedNow && listedOnce === made.invitation
  const shown = made && (listedNow ?? made)
  // Its requests are answered here: no notification for them.
  useShownInDialog(shown?.invitation)
  const { allowed, pending } = shown ? requestsOf(status, shown.invitation) : { allowed: undefined, pending: [] }
  const approval = pending.find((item) => item.request === picked) ?? pending[0]
  const expiresAt = shown?.expiresAt === undefined ? undefined : toMs(shown.expiresAt)
  const now = useNow(expiresAt)
  const expired = !!shown && expiresAt !== undefined && now >= expiresAt && !approval && !allowed

  const answering = !!approval || !!allowed || !!shown?.enrolled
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
      <button type="button" className="settings-btn" disabled={busy || making} onClick={again}>
        New code
      </button>
    </div>
  )
  const errorLine = error && (
    <p role="alert" className="chat-error">
      {error}
    </p>
  )

  if (endedBefore && round === 0) return newCode('This code no longer works.')
  if (error && !shown) return errorLine
  if (!shown)
    return (
      <div className="engine-qr engine-preparing">
        <DelayedLoader label="Making a code" />
      </div>
    )
  if (shown.enrolled) {
    // Shown as paired only once its grant committed (its row exists); until then it is being let in.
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
  if (allowed) {
    const line =
      allowed.state === 'away'
        ? `Waiting for ${allowed.name || 'the device'} to reconnect`
        : `Letting ${allowed.name || 'the device'} in…`
    return (
      <div className="engine-direct-progress">
        <p className="engine-direct-step" role="status">
          <DelayedLoader label={line} size="small" delayMs={0} />
          <span>{line}</span>
        </p>
        {errorLine}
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
        <RequestAllow
          pending={pending}
          picked={picked}
          onPick={setPicked}
          levels={levels}
          onLevel={(request, fields) => setLevels((all) => ({ ...all, [request]: fields }))}
          busy={busy}
          showDevice
          onAnswer={(_item, yes, access) => void answer(yes, access)}
        />
        {errorLine}
      </>
    )
  if (shown.ended === 'attempts_exhausted') return newCode('No tries left. This code no longer works.')
  if (shown.ended || expired) return newCode('This code no longer works.')
  // Revoked from Active invites (here or in another window): the status listed it and no longer does.
  if (revoked) return newCode('This code was revoked.')
  // A code never shows empty beside a live countdown: one that cannot be had offers a new one.
  if (!code)
    return codeLost ? (
      newCode('Couldn’t show this code.')
    ) : (
      <div className="engine-qr engine-preparing">
        <DelayedLoader label="Making a code" />
      </div>
    )

  const { host: ip, port } = splitDirectAddress(shown.address)
  // Its name, said instead of the IP where networking dials names.
  const hostName = hasFeatures(status, DIRECT_NAMES_FEATURE) ? shown.hostName : undefined
  return (
    <div className="engine-direct">
      <dl className="engine-direct-facts">
        {hostName && (
          <div className="engine-direct-fact">
            <dt title={NAME_TIP}>Computer name</dt>
            <dd aria-label="Computer name" title={`${hostName}\n${NAME_TIP}`}>
              {hostName}
            </dd>
          </div>
        )}
        <div className="engine-direct-fact">
          <dt>IP</dt>
          <dd aria-label="IP">{ip}</dd>
        </div>
        <div className="engine-direct-fact">
          <dt>Port</dt>
          <dd aria-label="Port">{port}</dd>
        </div>
        <div className="engine-direct-fact">
          <dt>Code</dt>
          <dd className="engine-direct-code" aria-label="Code" title="Read it to the other computer. It works for one device.">
            {code}
          </dd>
        </div>
      </dl>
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
      <p className="settings-muted engine-code-line" role="timer">
        {expiresAt !== undefined ? `Expires in ${clock(expiresAt - now)} · ` : ''}
        {tries(shown.attemptsLeft)}
      </p>
      {errorLine}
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
 * Connect to a computer → Pair with IP: the computer (its name where networking dials names, else its IP address), its
 * port and the code in ordinary fields, then Connect. While it runs, its step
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
  const portId = useId()
  const codeId = useId()
  const [address, setAddress] = useState('')
  const [port, setPort] = useState('')
  const [code, setCode] = useState('')
  const names = hasFeatures(status, DIRECT_NAMES_FEATURE)
  const [join, setJoin] = useState<string>()
  const current = join ? status?.directJoins?.find((item) => item.join === join) : undefined
  // A join still running from an earlier window (or resumed by a restarted helper) is followed, not started again,
  // and kept until its outcome has shown.
  const running = current ?? status?.directJoins?.find((item) => !item.done && !item.error)
  useEffect(() => {
    if (running && running.join !== join) setJoin(running.join)
  }, [running?.join, join])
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

  // How the last join ended shows until anything is edited or tried again: then only what is wrong now shows.
  const [cleared, setCleared] = useState<string>()
  const edited = (set: (value: string) => void) => (event: ChangeEvent<HTMLInputElement>) => {
    set(event.target.value)
    setError('')
    if (running?.error) setCleared(running.join)
  }

  const connect = async (event: FormEvent) => {
    event.preventDefault()
    if (!canonical || !address.trim()) return
    setError('')
    // The last outcome was shown: it goes before the next try.
    if (running && (running.error || running.done)) {
      setCleared(running.join)
      void window.mousse.platformRequest
        .request('netEngine.join.direct.dismiss', { join: running.join })
        .catch(() => undefined)
    }
    const typed = directAddress(address, port, names)
    if ('error' in typed) {
      setError(typed.error)
      return
    }
    const answer = await call<{ join: string }>('netEngine.join.direct', { address: typed.address, code: canonical })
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

  // A name typed for the join that ended: one that can't be found or reached says to try its IP.
  const triedHost = running?.address ? splitDirectAddress(running.address).host : ''
  const endedError = running?.join !== cleared ? running?.error : undefined
  const ended = endedError
    ? directJoinText(endedError, running?.attemptsLeft, isDirectName(triedHost) ? triedHost : undefined)
    : ''
  return (
    <form className="engine-pair-form" onSubmit={(event) => void connect(event)}>
      <div className="engine-direct-where">
        <div className="engine-direct-field">
          <label className="engine-field-label" htmlFor={addressId}>
            {names ? 'Computer name or IP' : 'IP address'}
          </label>
          <input
            id={addressId}
            className="settings-input"
            value={address}
            placeholder={names ? 'office-pc or 192.168.1.20' : '192.168.1.20'}
            title={names ? NAME_TIP : undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={edited(setAddress)}
          />
        </div>
        <div className="engine-direct-field">
          <label className="engine-field-label" htmlFor={portId}>
            Port
          </label>
          <input
            id={portId}
            className="settings-input"
            value={port}
            placeholder="47100"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            onChange={edited(setPort)}
          />
        </div>
      </div>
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
        onChange={edited(setCode)}
      />
      {endedError === 'needs_update' ? (
        <div className="engine-check-blocked" role="group" aria-label={NEEDS_UPDATE_LINE}>
          <p role="alert" className="engine-check-line">
            <CheckIcon ok={false} />
            <span>{NEEDS_UPDATE_LINE}</span>
          </p>
          <p className="settings-muted engine-check-todo" title="That computer runs an older Mousse.">
            {needsUpdateHint('that computer', 'there')}
          </p>

        </div>
      ) : (
        (ended || error) && (
          <p role="alert" className="chat-error">
            {ended || error}
          </p>
        )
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
