import { useEffect, useMemo, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import {
  DEFAULT_SCAN_INTERVAL_MS,
  groupedId,
  plusLinked,
  type DeviceWay,
  type NetEngineJoinPreview,
  type NetEngineStatus,
  type NetEngineWay
} from '../../../../shared/netEngine/local'
import { ArrowLeft, ChevronRight } from '../../../lib/icons'
import { Segmented } from '../../settings/SettingsRow'
import { DelayedLoader } from '../../ui/DelayedLoader'
import { defaultCamera, QrCode, Scanner, useInviteKeeper } from '../pairingParts'
import { EnterLinkPanel } from '../SendLinkParts'
import { SshAddSteps } from '../SshAddSteps'
import { CheckStep } from '../CheckStep'
import { wayFix, wayReason } from '../ways'
import { ThisComputerHead } from './HereCard'
import { DeviceIcon, MousseMark, WayIcon } from './marks'
import { usePage } from './pageApi'
import type { DeviceView } from './deviceView'
import { Duo } from './PairView'
import { inWayName, WAY_NAME } from '../../../../shared/netEngine/pairWays'
import { CardHead, Dot, IconButton, Side, TextButton } from './parts'
import { readTyped } from './typedAddress'
import { useDirectJoin } from './useDirectJoin'
import { copiedInvite, useAddPageOpen, useShownInvite } from './useShownInvite'
import { useWaysIn } from './useWaysIn'
import { useWhose } from './Whose'

type Kind = 'phone' | 'computer'

/** The ways an address and a code to type exist for; the others only have a link. */
const TYPED: readonly NetEngineWay[] = ['lan', 'tailnet']

const REACH: Partial<Record<NetEngineWay, (kind: Kind) => string>> = {
  lan: (kind) => `Works while ${kind === 'phone' ? 'your phone is' : 'both are'} on this network.`,
  tailnet: () => 'Works while both are on Tailscale.'
}

/** Where the other computer's side of the pairing is. */
type There =
  | { step: 'form' }
  | { step: 'scan' }
  | { step: 'ssh'; login: string }
  /** A link, checked from here before anything is sent; `code`: one that was sent, which asks for its code. */
  | { step: 'link'; ticket: string; host?: string; arrival: 'scan' | 'link'; code: boolean }

/**
 * Add a device: what this computer shows on the left, how the two would connect between them, and what to do on the
 * other device on the right, where a computer's own link, address or SSH login can be typed instead.
 */
export function AddDevice({
  status,
  first,
  initialLink,
  initialWay,
  mine,
  asked,
  onOpen,
  signIn,
  onBack
}: {
  status: NetEngineStatus
  /** Nothing is paired yet: this is the whole page. */
  first: boolean
  /** A `mousse://pair` link that opened Mousse. */
  initialLink?: string
  /** How the new device should connect, picked on Settings → This computer. */
  initialWay?: NetEngineWay
  /** The devices the Mousse ID brought, which need no adding. */
  mine: readonly DeviceView[]
  /** The invitations devices ask on right now. */
  asked: RefObject<ReadonlySet<string | undefined>>
  onOpen: (node: string) => void
  /** The Mousse ID card, for someone who isn't signed in. */
  signIn?: ReactNode
  onBack: () => void
}) {
  const page = usePage()
  const ready = status.helper.state === 'running'
  const [kind, setKind] = useState<Kind>(initialLink ? 'computer' : 'phone')
  const [picked, setPicked] = useState<NetEngineWay | undefined>(initialWay)
  const [asCode, setAsCode] = useState(false)
  const [more, setMore] = useState(false)
  const [there, setThere] = useState<There>({ step: 'form' })
  const [text, setText] = useState('')
  useAddPageOpen(asked)
  const take = useInviteKeeper(status.invites)
  const ways = useWaysIn(ready, status)
  const usable = (ways.list ?? []).filter((item) => item.state === 'ready').map((item) => item.way)
  const way = picked && usable.includes(picked) ? picked : usable[0]
  const code = asCode && !!way && TYPED.includes(way)
  const { invite, again } = useShownInvite({ status, ready, kind: code ? 'code' : 'link', way, take })
  const typed = useMemo(() => readTyped(text), [text])
  const join = useDirectJoin(status)

  const readLink = (ticket: string, arrival: 'scan' | 'link', host?: string) => {
    const go = (sent: boolean) => setThere({ step: 'link', ticket, arrival, code: sent, ...(host ? { host } : {}) })
    void window.mousse.platformRequest
      .request<NetEngineJoinPreview>('netEngine.join.preview', { ticket })
      .then((value) => go(value?.kind === 2), () => go(false))
  }
  useEffect(() => {
    if (!initialLink) return
    setKind('computer')
    setText(initialLink)
    const read = readTyped(initialLink)
    if (read?.kind === 'link') readLink(read.ticket, 'link', read.host)
  }, [initialLink])

  const pick = (next: Kind) => {
    setKind(next)
    setAsCode(next === 'computer')
    setThere({ step: 'form' })
    setText('')
    join.clear()
  }
  const phone = kind === 'phone'
  const already = mine.filter((view) => view.phone === phone)
  // What is typed on the right takes over: this computer's own code only matters while nothing is.
  const busyThere = !!text.trim() || there.step !== 'form' || !!join.running
  const rest = usable.filter((item) => item !== way)
  const missing = (ways.list ?? []).filter((item) => item.state !== 'ready')

  return (
    <div className="dp-add-page">
      <div className="dp-add-head">
        {!first && (
          <IconButton label="Back" onClick={onBack}>
            <ArrowLeft size={16} />
          </IconButton>
        )}
        <b>{first ? 'Add your first device' : 'Add a device'}</b>
        <Segmented<Kind>
          ariaLabel="What are you adding?"
          value={kind}
          options={[
            { value: 'phone', label: 'Phone' },
            { value: 'computer', label: 'Computer' }
          ]}
          onChange={pick}
        />
      </div>
      {plusLinked(status.plus) ? (
        <div className="dp-banner dp-by-id">
          <MousseMark size={18} />
          <span>
            <b>Sign in on {phone ? 'your phone' : 'it'} with your Mousse ID</b>
            <span className="dp-muted"> and it shows up here by itself. No code.</span>
            {already.length > 0 && (
              <span className="dp-already">
                <span className="dp-muted">Already here:</span>
                {already.map((view) => (
                  <TextButton key={view.node} title={`Open ${view.name}`} onClick={() => onOpen(view.node)}>
                    {view.name}
                  </TextButton>
                ))}
              </span>
            )}
          </span>
        </div>
      ) : (
        signIn
      )}
      <Duo ways={3}>
        <Side id="here" label="This computer" dim={busyThere}>
          <div className="dp-page">
            <ThisComputerHead />
            <div className="dp-show">
              {ways.error ? (
                <p role="alert" className="dp-warn">
                  {ways.error}
                </p>
              ) : ways.list && !way ? (
                // Something from the other computer is being entered: this one needs no way of its own for that.
                !busyThere && <p className="dp-muted">Turn on a way to connect first.</p>
              ) : invite.is === 'making' ? (
                <DelayedLoader label="Making a code" />
              ) : invite.is === 'failed' ? (
                <p role="alert" className="dp-warn">
                  {invite.error}
                </p>
              ) : invite.is === 'ended' ? (
                <p className="dp-muted">This one doesn’t work any more.</p>
              ) : invite.is === 'link' ? (
                <>
                  <QrCode text={invite.uri} size={140} />
                  {status.me && (
                    <p className="dp-muted" title="Where you paste the link you see this ID too, to check it is really this computer.">
                      ID <code>{groupedId(status.me.device)}</code>
                    </p>
                  )}
                </>
              ) : (
                <dl className="dp-facts">
                  <dt>Address</dt>
                  <dd>{invite.address}</dd>
                  {invite.hostName && <dd className="dp-muted">or {invite.hostName}</dd>}
                  <dt>Code</dt>
                  <dd className="dp-code">{invite.code}</dd>
                </dl>
              )}
            </div>
            {way && (
              <div className="dp-actions center">
                {invite.is === 'ended' || invite.is === 'failed' ? (
                  <button type="button" className="settings-btn" onClick={again}>
                    New code
                  </button>
                ) : (
                  <Copied invite={invite} />
                )}
                {TYPED.includes(way) && (
                  <button type="button" className="settings-btn" onClick={() => setAsCode(!asCode)}>
                    {code ? 'QR code' : 'Type it instead'}
                  </button>
                )}
              </div>
            )}
          </div>
        </Side>

        <div className="dp-mid">
          <div className="dp-slot" role="status">
            {busyThere ? (
              <span className="dp-status-text">
                <Dot tone={join.error ? 'warn' : 'off'} />
                <span>{join.running?.line ?? (join.error ? 'Not connected' : there.step !== 'form' || typed ? 'Found how to connect' : 'Keep typing…')}</span>
              </span>
            ) : (
              way && (
                <span className="dp-status-text">
                  <Dot tone="ask" waiting />
                  <span>{`Waiting for your ${kind}`}</span>
                </span>
              )
            )}
          </div>
          <div className="dp-lanes">
            {busyThere ? (
              <WayLine {...typedWay(typed, there)} />
            ) : (
              way && <WayLine way={way} ownRelay name={inWayName(way)} />
            )}
          </div>
          {!busyThere && (
            <>
              {way && <p className="dp-muted dp-center dp-reach">{REACH[way]?.(kind) ?? 'Works from anywhere.'}</p>}
              <div className="dp-actions center">
                {rest.map((item) => (
                  <button key={item} type="button" className="settings-btn" onClick={() => setPicked(item)}>
                    <WayIcon way={item} ownRelay size={14} /> {inWayName(item)}
                  </button>
                ))}
                {missing.length > 0 && way && (
                  <TextButton onClick={() => setMore(!more)}>{more ? 'Fewer ways' : rest.length ? 'More…' : 'Other ways…'}</TextButton>
                )}
              </div>
              {(more || (ways.list && !way)) && missing.length > 0 && (
                <div className="dp-options">
                  {missing.map((item) => {
                    const fix = wayFix(item, status.reach)
                    return (
                      <button
                        key={item.way}
                        type="button"
                        className="dp-option quiet"
                        disabled={!fix || ways.busy}
                        onClick={() =>
                          fix === 'turn-on'
                            ? void ways.turnOn(item.way).then(() => setPicked(item.way))
                            : page.thisComputer?.('devices-engine-reach')
                        }
                      >
                        <WayIcon way={item.way} ownRelay />
                        <span>
                          {inWayName(item.way)}
                          <small>{wayReason(item.way, item.reason)}</small>
                        </span>
                        {fix && <b>{fix === 'turn-on' ? 'Turn on' : 'Set up'}</b>}
                        {fix === 'set-up' && <ChevronRight size={13} aria-hidden="true" />}
                      </button>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>

        <Side id="there" label={phone ? 'Your phone' : 'The other computer'}>
          <div className="dp-page">
            <CardHead icon={<DeviceIcon phone={phone} size={17} />} name={phone ? 'Your phone' : 'Other computer'} sub="Not connected yet">
              {there.step !== 'form' && (
                <IconButton
                  label="Back"
                  onClick={() => {
                    setThere({ step: 'form' })
                    setText('')
                  }}
                >
                  <ArrowLeft size={15} />
                </IconButton>
              )}
            </CardHead>
            {phone ? (
              <Steps
                list={
                  code
                    ? ['On it, open Pair a computer in Mousse', 'Tap Pair with IP', 'Type in what you see here']
                    : ['On it, open Pair a computer in Mousse', 'Tap Scan QR code', 'Point it at the code']
                }
              />
            ) : there.step === 'ssh' ? (
              <SshAddSteps start={there.login} onDone={page.reload} />
            ) : there.step === 'scan' ? (
              <Scanner
                camera={defaultCamera}
                everyMs={status.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS}
                onText={(value) => {
                  const read = readTyped(value)
                  if (read?.kind !== 'link') return false
                  readLink(read.ticket, 'scan', read.host)
                  return true
                }}
              />
            ) : there.step === 'link' ? (
              there.code ? (
                <EnterLinkPanel status={status} initialLink={there.ticket} onJoined={page.reload} />
              ) : (
                <CheckStep ticket={there.ticket} host={there.host} arrival={there.arrival} onJoined={page.reload} onCancel={() => setThere({ step: 'form' })} />
              )
            ) : (
              <>
                {!text && !join.running && (
                  <Steps
                    list={['Open Mousse on it', 'Go to Settings, Devices, Add a device', code ? 'Type in what you see here' : 'Scan this code, or paste its link']}
                  />
                )}
                <TypedForm
                  text={text}
                  onText={(value) => {
                    setText(value)
                    join.clear()
                  }}
                  join={join}
                  typed={typed}
                  canSsh={!!status.reach}
                  onLink={(ticket, host) => readLink(ticket, 'link', host)}
                  onSsh={(login) => setThere({ step: 'ssh', login })}
                  onScan={() => setThere({ step: 'scan' })}
                />
              </>
            )}
          </div>
        </Side>
      </Duo>
      {!join.running && (
        <p className="dp-muted dp-add-foot">
          {there.step === 'ssh' || typed?.kind === 'ssh'
            ? 'SSH uses your own sign-in there, so nobody has to say yes.'
            : busyThere
              ? 'It asks for a yes there first.'
              : 'Nothing gets in until you say yes here.'}
        </p>
      )}
    </div>
  )
}

/** How what was typed would connect, as the line between the two. */
function typedWay(typed: ReturnType<typeof readTyped>, there: There): { way?: DeviceWay; name: string } {
  if (there.step === 'ssh' || typed?.kind === 'ssh') return { way: 'ssh', name: WAY_NAME.ssh }
  if (typed?.kind === 'address' && typed.way) return { way: typed.way, name: WAY_NAME[typed.way] }
  if (there.step === 'link' || typed?.kind === 'link') return { way: 'tunnel', name: 'Mousse link' }
  return { name: typed ? 'By its name' : 'Not sure yet' }
}

const WayLine = ({ way, name, ownRelay }: { way?: DeviceWay; name: string; ownRelay?: boolean }) => (
  <div className="dp-wrap">
    <div className="dp-lane idle">
      <i className="dp-lane-line" />
      <span className="dp-lane-label">
        <span className="dp-lane-icon" aria-hidden="true">
          {way && <WayIcon way={way} ownRelay={ownRelay} size={17} />}
        </span>
        <span className="dp-lane-text">
          <span>{name}</span>
        </span>
      </span>
      <i className="dp-lane-line end" />
    </div>
  </div>
)

const Steps = ({ list }: { list: readonly string[] }) => (
  <ol className="dp-steps">
    {list.map((step) => (
      <li key={step}>{step}</li>
    ))}
  </ol>
)

/** Copies what the card shows: the link, or the address and code together. */
function Copied({ invite }: { invite: ReturnType<typeof useShownInvite>['invite'] }) {
  const [copied, setCopied] = useState(false)
  const text = invite.is === 'link' ? invite.uri : invite.is === 'code' ? `${invite.address}\n${invite.code}` : ''
  useEffect(() => setCopied(false), [text])
  const copy = () => {
    if (invite.is !== 'link' && invite.is !== 'code') return
    copiedInvite(invite.invitation)
    void navigator.clipboard.writeText(text).then(() => setCopied(true))
  }
  return (
    <button type="button" className="settings-btn" disabled={!text} onClick={copy}>
      {copied ? 'Copied' : invite.is === 'code' ? 'Copy' : 'Copy link'}
    </button>
  )
}

/** The other computer's own link, address or SSH login, for when it is easier to type here. */
function TypedForm({
  text,
  onText,
  typed,
  join,
  canSsh,
  onLink,
  onSsh,
  onScan
}: {
  text: string
  onText: (text: string) => void
  typed: ReturnType<typeof readTyped>
  join: ReturnType<typeof useDirectJoin>
  canSsh: boolean
  onLink: (ticket: string, host?: string) => void
  onSsh: (login: string) => void
  onScan: () => void
}) {
  const [code, setCode] = useState('')
  const [wrong, setWrong] = useState('')
  const { question, whose } = useWhose(usePage().people, join.busy)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!typed) return setWrong('That’s not a link, address or SSH login.')
    if (typed.kind === 'link') return onLink(typed.ticket, typed.host)
    if (typed.kind === 'ssh') return canSsh ? onSsh(text.trim()) : setWrong('SSH isn’t ready on this computer yet.')
    if (whose !== undefined) void join.connect(text.trim(), code, whose)
  }
  if (join.running)
    return (
      <div className="dp-typed">
        {join.running.shortId && (
          <p className="dp-muted" title="The other computer shows the same id when it asks.">
            This computer’s ID: <code>{join.running.shortId}</code>
          </p>
        )}
        <div className="dp-actions end">
          <button type="button" className="settings-btn" disabled={join.busy} onClick={join.running.cancel}>
            Cancel
          </button>
        </div>
      </div>
    )
  const error = wrong || join.error
  return (
    <form className="dp-typed" onSubmit={submit}>
      <label>
        <span className="dp-muted">Or type what it shows, or an SSH login</span>
        <input
          className="settings-input"
          autoComplete="off"
          spellCheck={false}
          value={text}
          placeholder="Link, address or user@host"
          onChange={(event) => {
            setWrong('')
            onText(event.target.value)
          }}
        />
      </label>
      {typed?.kind === 'address' && (
        <input
          className="settings-input"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={code}
          placeholder="Code, like K7QM-2XPA-9RTE"
          aria-label="The code it shows"
          onChange={(event) => {
            setCode(event.target.value)
            join.clear()
          }}
        />
      )}
      {typed?.kind === 'address' && question}
      {error && (
        <p role="alert" className="dp-warn">
          {error}
        </p>
      )}
      {text.trim() ? (
        <div className="dp-actions end">
          {typed?.kind === 'address' && !typed.way && canSsh && (
            <TextButton title="Signs in with your SSH keys instead of a code" onClick={() => onSsh(text.trim())}>
              Use SSH
            </TextButton>
          )}
          <button type="submit" className="settings-btn ui-btn-primary" disabled={join.busy || (typed?.kind === 'address' && whose === undefined)}>
            {typed?.kind === 'link' || typed?.kind === 'ssh' ? 'Continue' : 'Connect'}
          </button>
        </div>
      ) : (
        <TextButton title="Reads the QR code it shows" onClick={onScan}>
          Use this computer’s camera
        </TextButton>
      )}
    </form>
  )
}
