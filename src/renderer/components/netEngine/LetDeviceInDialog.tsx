import { useCallback, useEffect, useState } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import {
  groupedId,
  type NetEngineApproval,
  type NetEngineInvite,
  type NetEngineStatus,
  type NetEngineWay,
  type NetEngineWayReadiness
} from '../../../shared/netEngine/local'
import { Modal } from '../ui/Modal'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Segmented } from '../settings/SettingsRow'
import { CopyButton } from '../settings/IconButtons'
import { useDaemonCall } from '../devices/useDaemonCall'
import { useShownInDialog } from './ActiveInvites'
import { RequestAllow } from './RequestAllow'
import { CloudflareSetup } from './CloudflareSetup'
import {
  BackButton,
  ChoiceRow,
  clock,
  Preparing,
  QrCode,
  toMs,
  useInviteKeeper,
  useNow,
  type TakeInvite
} from './pairingParts'
import { DirectInvitePanel, type DirectWay } from './PairWithIpParts'
import { JoinedLine } from './SendLinkParts'
import { hasFeatures, WAY_LABEL, WAY_ORDER, wayFix, wayReason } from './ways'

/** A code-free pairing link: the text to copy, which its QR code holds too. */
interface Invite {
  invitation: string
  uri: string
  expiresAt?: number
  ways?: NetEngineWay[]
}

/** What the dialog shows: the invitation to share, the list of ways (to pick or set one up), or the tunnel's setup. */
type View = 'code' | 'ways' | 'tunnel'

/** How it is shared: a code-free link (with its QR code), or (Pair with IP) an address and a code read out. */
type Share = 'link' | 'ip'

/** The ways Pair with IP shows an address for. */
const DIRECT_WAYS: readonly NetEngineWay[] = ['lan', 'tailnet']

/** Where the dialog opens when Reach this computer opens it: the tunnel's setup, or a link over one way. */
export type LetDeviceInStart = { kind: 'tunnel' } | { kind: 'link'; way?: NetEngineWay }

/**
 * Let a device in: the link to copy, Show QR for the same invitation, and the way it connects over with Pick another
 * way; Pair with IP beside it when the helper offers it. It opens on a link for the nearest ready way; with none
 * ready, on the list of ways with what fixes each. The device's request is answered here with the access it gets.
 * What it shows is kept above the tabs, and nothing ends when it closes: an invitation stays open until it is used,
 * expires or is revoked (Active invites lists it).
 */
export function LetDeviceInDialog({
  status,
  initial,
  onClose,
  onSetUp
}: {
  status: NetEngineStatus | undefined
  /** Opens at this step instead of a link for the nearest ready way. */
  initial?: LetDeviceInStart
  onClose: () => void
  /** Opens Reach this computer for a way that needs setting up there (the dialog closes). */
  onSetUp: (way: NetEngineWay) => void
}) {
  const engine = status && status.helper.state !== 'not_in_build' ? status : undefined
  const ready = engine?.helper.state === 'running'
  const picker = hasFeatures(status, 'route-readiness', 'invite-way')
  // A link names its way only to a helper that takes one.
  const pickWay = hasFeatures(status, 'invite-way')
  const [view, setView] = useState<View | undefined>(
    initial?.kind === 'tunnel' ? 'tunnel' : initial?.kind === 'link' ? 'code' : undefined
  )
  // Pair with IP, only from a helper that lists it. A Pair with IP code this computer shows already opens that tab.
  const pairWithIp = hasFeatures(status, 'pair-with-ip')
  const shownDirect = pairWithIp
    ? engine?.directs?.find((item) => !item.ended && !item.enrolled)
    : undefined
  const [share, setShare] = useState<Share>(initial?.kind !== 'link' && shownDirect ? 'ip' : 'link')
  // The way of each tab, so switching tabs keeps the way each one shows.
  const [wayOf, setWayOf] = useState<Partial<Record<Share, NetEngineWay>>>(() =>
    initial?.kind === 'link' ? { link: initial.way } : shownDirect ? { ip: shownDirect.way } : {}
  )
  const way = wayOf[share]
  const setWay = (next: NetEngineWay) => setWayOf((all) => ({ ...all, [share]: next }))
  // The QR code under the link stays open or hidden across tabs.
  const [qr, setQr] = useState(false)
  const take = useInviteKeeper(engine?.invites)
  const ways = useWays(picker && ready, status)
  // The tunnel's setup is a step here when this computer can run Cloudflare Tunnel itself.
  const managedTunnel = hasFeatures(status, 'managed-tunnel') && !!engine?.cloudflare
  const setUp = (next: NetEngineWay) => (next === 'tunnel' && managedTunnel ? setView('tunnel') : onSetUp(next))
  // A device asked to come in (or was let in): the dialog shows only that.
  const [answering, setAnswering] = useState(false)
  const { busy, error, setError, call } = useDaemonCall()

  // Once networking runs, open on a link for the nearest ready way, or on the list when none is ready. A helper
  // without the picker makes a link as before.
  const readyWays = (ways.list ?? []).filter((item) => item.state === 'ready').map((item) => item.way)
  const nearest = readyWays[0]
  useEffect(() => {
    if (view || !ready) return
    if (!picker) setView('code')
    else if (ways.list) {
      // A tab that shows a way already keeps it.
      if (nearest && !way) setWayOf((all) => ({ ...all, [share]: nearest }))
      setView(nearest || way ? 'code' : 'ways')
    }
  }, [view, ready, picker, ways.list, nearest, share, way])

  const pickShare = (next: Share) => {
    if (next === share) return
    // Pair with IP shows an address on the same network or the tailnet: the first of those that is ready.
    if (next === 'ip' && !(wayOf.ip && DIRECT_WAYS.includes(wayOf.ip)))
      setWayOf((all) => ({ ...all, ip: readyWays.find((item) => DIRECT_WAYS.includes(item)) ?? 'lan' }))
    // The link takes the nearest ready way when the dialog opened on Pair with IP.
    if (next === 'link' && !wayOf.link && nearest) setWayOf((all) => ({ ...all, link: nearest }))
    setShare(next)
  }
  const makeFor = (next: NetEngineWay) => {
    setWay(next)
    setView('code')
  }

  const back =
    view === 'tunnel' && picker
      ? () => setView('ways')
      : view === 'ways' && (nearest || way)
        ? () => setView('code')
        : undefined

  return (
    <Modal
      open
      className="engine-pair-modal"
      title={view === 'tunnel' ? 'Cloudflare Tunnel' : 'Let a device in'}
      headerStart={back ? <BackButton onBack={back} /> : undefined}
      onClose={onClose}
    >
      <div className="engine-dialog" data-step={view ?? 'starting'}>
        {!view &&
          (status ? <Preparing helper={status.helper} ready={ready && !ways.error && !error} /> : null)}
        {view === 'ways' && ways.list && (
          <WayPicker
            // Pair with IP picks only among the ways it can show an address for.
            ways={share === 'ip' ? { ...ways, list: ways.list.filter((item) => DIRECT_WAYS.includes(item.way)) } : ways}
            reach={status?.reach}
            current={way}
            action={share === 'ip' ? 'Make code' : 'Make link'}
            onMake={makeFor}
            onSetUp={setUp}
          />
        )}
        {view === 'tunnel' && (
          <CloudflareSetup
            connection={engine?.cloudflare}
            readiness={hasFeatures(status, 'route-readiness')}
            onMake={() => makeFor('tunnel')}
            onOwnTunnel={() => onSetUp('tunnel')}
          />
        )}
        {view === 'code' && engine && (
          <>
            {pairWithIp && !answering && (
              <Segmented
                ariaLabel="How to share it"
                value={share}
                options={[
                  { value: 'link', label: 'Link', title: 'A link to copy or scan. You allow the device.' },
                  { value: 'ip' as const, label: 'Pair with IP', title: 'An address and a code to read out' }
                ]}
                onChange={pickShare}
              />
            )}
            {share === 'ip' && pairWithIp ? (
              way && DIRECT_WAYS.includes(way) ? (
                <DirectInvitePanel
                  key={way}
                  status={engine}
                  way={way as DirectWay}
                  take={take}
                  onAnswering={setAnswering}
                />
              ) : (
                <p className="settings-muted" role="status">
                  Needs the same network or Tailscale.
                </p>
              )
            ) : (
              <LinkStep
                key={way ?? 'any'}
                status={engine}
                ready={ready}
                way={pickWay ? way : undefined}
                picker={picker}
                take={take}
                qr={qr}
                onQr={setQr}
                busy={busy}
                call={call}
                error={error}
                setError={setError}
                onAnswering={setAnswering}
              />
            )}
            {picker && !answering && (
              <div className="engine-pair-row">
                <span title={way ? undefined : 'Any ready way'}>
                  Connects over {way ? WAY_LABEL[way] : 'any ready way'}
                </span>
                <button type="button" className="engine-quiet-btn" onClick={() => setView('ways')}>
                  Pick another way
                </button>
              </div>
            )}
          </>
        )}
        {(ways.error || (error && view !== 'code')) && (
          <p role="alert" className="chat-error">
            {ways.error || error}
          </p>
        )}
      </div>
    </Modal>
  )
}

interface Ways {
  /** Every way, nearest first, once the helper said; undefined before. */
  list: NetEngineWayReadiness[] | undefined
  busy: boolean
  error: string
  /** Turns a way's switch on in Reach and reads the ways again. */
  turnOn: (way: NetEngineWay) => Promise<void>
}

/**
 * The ways this computer has and whether each is ready, read again when Reach or the Cloudflare connection changes,
 * here or elsewhere.
 */
function useWays(enabled: boolean, status: NetEngineStatus | undefined): Ways {
  const { busy, error, call } = useDaemonCall()
  const [list, setList] = useState<NetEngineWayReadiness[]>()
  const [round, setRound] = useState(0)
  const reachKey = JSON.stringify([status?.reach ?? null, status?.cloudflare?.state ?? null])

  const load = useCallback(async () => {
    const answer = await call<{ ways: NetEngineWayReadiness[] }>('netEngine.routes.available', {})
    if (!answer) return
    setList([...answer.value.ways].sort((a, b) => WAY_ORDER.indexOf(a.way) - WAY_ORDER.indexOf(b.way)))
  }, [call])
  useEffect(() => {
    if (enabled) void load()
  }, [enabled, load, round, reachKey])

  const turnOn = async (way: NetEngineWay) => {
    if (await call('netEngine.routes.config', way === 'lan' ? { lan: true } : { tailnet: true }))
      setRound((value) => value + 1)
  }
  return { list, busy, error, turnOn }
}

/** "How will it connect?": each way and whether it is ready; ready ones are picked, the others say why. */
function WayPicker({
  ways,
  reach,
  current,
  action,
  onMake,
  onSetUp
}: {
  ways: Ways
  reach: NetEngineStatus['reach'] | undefined
  /** The way shown before, picked first while it is ready. */
  current?: NetEngineWay
  /** The button's words: Make link, or Make code for Pair with IP. */
  action: string
  onMake: (way: NetEngineWay) => void
  onSetUp: (way: NetEngineWay) => void
}) {
  const list = ways.list ?? []
  const [picked, setPicked] = useState<NetEngineWay | undefined>(current)
  // The picked way stays while it is ready; otherwise the nearest ready one is picked.
  const chosen =
    picked && list.some((item) => item.way === picked && item.state === 'ready')
      ? picked
      : list.find((item) => item.state === 'ready')?.way

  return (
    <div className="engine-choices">
      <p id="engine-ways-title" className="engine-choices-title">
        How will it connect?
      </p>
      <div className="engine-choice-list" role="radiogroup" aria-labelledby="engine-ways-title">
        {list.map((item) => {
          const on = item.state === 'ready'
          const fix = wayFix(item, reach)
          return (
            <ChoiceRow
              key={item.way}
              selected={chosen === item.way}
              disabled={!on}
              dim={!on}
              title={on ? item.routes.join(', ') : undefined}
              label={WAY_LABEL[item.way]}
              detail={
                on ? (
                  <>
                    <span className="engine-ready-dot" aria-hidden="true" />
                    Ready
                  </>
                ) : (
                  wayReason(item.way, item.reason)
                )
              }
              onPick={() => setPicked(item.way)}
            >
              {fix === 'turn-on' && (
                <button
                  type="button"
                  className="settings-btn engine-way-fix"
                  disabled={ways.busy}
                  onClick={(event) => {
                    event.stopPropagation()
                    void ways.turnOn(item.way)
                  }}
                >
                  Turn on
                </button>
              )}
              {fix === 'set-up' && (
                <button
                  type="button"
                  className="settings-btn engine-way-fix"
                  title="In Reach this computer"
                  onClick={(event) => {
                    event.stopPropagation()
                    onSetUp(item.way)
                  }}
                >
                  Set up
                </button>
              )}
            </ChoiceRow>
          )
        })}
      </div>
      <div className="devices-dialog-actions">
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={!chosen || ways.busy}
          onClick={() => chosen && onMake(chosen)}
        >
          {action}
        </button>
      </div>
    </div>
  )
}

/** The open link this computer made for `way` (any way when the helper names none), newest first. */
const openLinkFor = (invites: NetEngineInvite[] | undefined, way: NetEngineWay | undefined, now: number) =>
  invites?.find(
    (item) =>
      item.kind === 'link' &&
      (way ? item.way === way : true) &&
      (item.expiresAt === undefined || toMs(item.expiresAt) > now)
  )

/**
 * The code-free link for one way: the link with Copy, "Used once · expires in m:ss", and Show QR for the same
 * invitation. The one this computer made already for that way (in this dialog or before it closed) is shown again;
 * a new one when none is open. The device's request shows here as Allow; once allowed, its row's state.
 */
function LinkStep({
  status,
  ready,
  way,
  picker,
  take,
  qr,
  onQr,
  busy,
  call,
  error,
  setError,
  onAnswering
}: {
  status: NetEngineStatus
  ready: boolean
  way?: NetEngineWay
  picker: boolean
  take: TakeInvite
  qr: boolean
  onQr: (open: boolean) => void
  busy: boolean
  call: ReturnType<typeof useDaemonCall>['call']
  error: string
  setError: (text: string) => void
  /** A device's request shows (or it was let in): nothing else goes with it. */
  onAnswering: (answering: boolean) => void
}) {
  const [invite, setInvite] = useState<Invite>()
  // Who was let in on the shown link, and that link: a phone's row is found by the invitation it came on.
  const [allowed, setAllowed] = useState<{ name: string; invitation?: string }>()
  // A new link, not the one shown before (that one expired, or was refused).
  const [fresh, setFresh] = useState(false)
  // The link shown ended by itself (expired) or from elsewhere (revoked): no new one until New link.
  const [ended, setEnded] = useState<'expired' | 'revoked' | 'used' | 'ended' | undefined>(() =>
    take.ended?.(`link:${way ?? 'any'}`) ? 'ended' : undefined
  )
  // The devices that asked on the shown link, and the link once it ended: one answered elsewhere (Active invites,
  // another window) used it.
  const [asked, setAsked] = useState<NetEngineApproval[]>([])
  const [endedLink, setEndedLink] = useState<string>()

  useEffect(() => {
    if (!ready || invite || allowed || ended) return
    let live = true
    const key = `link:${way ?? 'any'}`
    const make = async (): Promise<Invite> => {
      const open = fresh ? undefined : openLinkFor(status.invites, way, Date.now())
      if (open) {
        const share = await window.mousse.platformRequest
          .request<{ uri?: string }>('netEngine.invite.code', { invitation: open.invitation })
          .catch(() => undefined)
        if (share?.uri) return { invitation: open.invitation, uri: share.uri, expiresAt: open.expiresAt }
      }
      const answer = await call<Invite>('netEngine.invite', way ? { way } : {})
      if (!answer) throw new Error('not made')
      return answer.value
    }
    void take(key, make, fresh).then(
      (made) => {
        if (!live) return
        setFresh(false)
        setInvite(made)
      },
      () => undefined
    )
    return () => {
      live = false
    }
    // The open invitations are read when a link is needed, not each time they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, invite, allowed, ended, way, call, take, fresh])

  // Its request is answered here: no notification for it.
  useShownInDialog(invite?.invitation)
  const expiresAt = invite?.expiresAt === undefined ? undefined : toMs(invite.expiresAt)
  const now = useNow(expiresAt)
  // Every device asking on this link; the owner picks which one the Allow answers.
  const pending = invite ? status.approvals.filter((item) => item.invitation === invite.invitation) : []
  const [picked, setPicked] = useState<string>()
  const [levels, setLevels] = useState<Record<string, AccessPresetFields>>({})
  const approval = pending.find((item) => item.request === picked) ?? pending[0]
  const answering = !!approval || !!allowed
  useEffect(() => onAnswering(answering), [answering, onAnswering])
  useEffect(() => () => onAnswering(false), [onAnswering])
  // Revoked elsewhere (Active invites) or expired: a new link takes its place. Revoked means the status listed it
  // once and no longer does, so a link just made is not taken for gone before the status catches up.
  const listed = !!invite && !!status.invites?.some((item) => item.invitation === invite.invitation)
  const [seen, setSeen] = useState<string>()
  useEffect(() => {
    if (listed && invite) setSeen(invite.invitation)
  }, [listed, invite])
  const gone =
    !!invite &&
    !approval &&
    !allowed &&
    ((expiresAt !== undefined && now >= expiresAt) || (seen === invite.invitation && !listed))
  const askedNow = pending.map((item) => item.request).join(' ')
  useEffect(() => {
    if (pending.length)
      setAsked((all) => [...all.filter((item) => !pending.some((next) => next.request === item.request)), ...pending])
    // Read when the requests on the link change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedNow])
  // How it ended, as the helper said: used (allowed or refused elsewhere), revoked, expired.
  const why = invite ? status.endedInvites?.find((item) => item.invitation === invite.invitation)?.reason : undefined
  useEffect(() => {
    if (!gone || !invite) return
    // Say so, and make another only on New link. With no reason given, a device that asked on it means it was used.
    setEnded(
      why === 'used' || why === 'pairing_declined'
        ? 'used'
        : why === 'cancelled'
          ? 'revoked'
          : why === 'expired' || (expiresAt !== undefined && Date.now() >= expiresAt)
            ? 'expired'
            : why
              ? 'ended'
              : asked.length
                ? 'used'
                : 'revoked'
    )
    setEndedLink(invite.invitation)
    setInvite(undefined)
  }, [gone, invite, expiresAt, asked.length, why])
  // Allowed elsewhere: once its row is here, it shows as let in, as an Allow here does. A phone is found by the link
  // it came on, a computer by the request it made.
  const phone =
    ended === 'used' && !allowed && endedLink
      ? status.devices.find((device) => device.deviceKind === 'phone' && device.phoneInvitation === endedLink)
      : undefined
  const computer =
    ended === 'used' && !allowed
      ? asked.find((item) =>
          status.devices.some(
            (device) =>
              device.deviceKind !== 'phone' &&
              device.direction !== 'out' &&
              (item.identity && device.shortId ? item.identity.startsWith(device.shortId) : device.name === item.name)
          )
        )
      : undefined
  const letInElsewhere = phone ? { name: phone.name, invitation: endedLink } : computer ? { name: computer.name } : undefined
  const letInName = letInElsewhere?.name
  useEffect(() => {
    if (letInElsewhere) setAllowed(letInElsewhere)
    // Once, when its row shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [letInName])
  const newLink = () => {
    setEnded(undefined)
    setAsked([])
    setEndedLink(undefined)
    setFresh(true)
  }

  const answer = async (item: NetEngineApproval, yes: boolean, access?: AccessPresetFields) => {
    setError('')
    if (await call('netEngine.approve', { request: item.request, yes, ...(yes && access ? { access } : {}) })) {
      if (yes) setAllowed({ name: item.name, invitation: item.invitation })
      else {
        // Refused: the helper ended that link; the next device gets a new one.
        setAsked([])
        setFresh(true)
        setInvite(undefined)
      }
    }
  }

  const joined =
    allowed &&
    (status.devices.find(
      (device) => device.phoneInvitation === (allowed.invitation ?? invite?.invitation) && device.deviceKind === 'phone'
    ) ??
      status.devices.find((device) => device.deviceKind !== 'phone' && device.name === allowed.name && device.direction !== 'out'))
  if (allowed)
    return joined ? (
      <JoinedLine device={joined} />
    ) : (
      <p role="status" className="settings-muted">
        Letting {allowed.name} in…
      </p>
    )
  if (approval)
    return (
      <RequestAllow
        pending={pending}
        picked={picked}
        onPick={setPicked}
        levels={levels}
        onLevel={(request, fields) => setLevels((all) => ({ ...all, [request]: fields }))}
        busy={busy}
        showDevice={hasFeatures(status, 'pair-with-ip')}
        onAnswer={(item, yes, access) => void answer(item, yes, access)}
      />
    )
  if (ended)
    return (
      <div className="engine-link-ended" role="group" aria-label="Link ended">
        <p role="status">
          {ended === 'expired'
            ? 'This link expired.'
            : ended === 'revoked'
              ? 'This link was revoked.'
              : ended === 'used'
                ? 'This link was used.'
                : 'This link no longer works.'}
        </p>
        <button type="button" className="settings-btn" disabled={busy} onClick={newLink}>
          New link
        </button>
      </div>
    )
  return (
    <div className="engine-code">
      {invite ? (
        <div className="engine-link">
          {status.me && (
            <p
              className="settings-muted engine-link-self"
              title="A computer that opens this link shows this name and id. If its screen shows another, the link was changed on its way."
            >
              This computer · {status.me.name} · <span className="engine-device-id">{groupedId(status.me.device)}</span>
            </p>
          )}
          <div className="engine-paste">
            <input className="settings-input" readOnly value={invite.uri} aria-label="Link" />
            <CopyButton text={invite.uri} label="Copy link" />
          </div>
          <div className="engine-link-meta">
            <p
              className="settings-muted"
              role="timer"
              title="Whoever opens it asks you to Allow. It stays open after you close this, until it is used or expires."
            >
              {expiresAt !== undefined ? `Used once · expires in ${clock(expiresAt - now)}` : 'Used once'}
            </p>
            <button type="button" className="engine-quiet-btn" aria-expanded={qr} onClick={() => onQr(!qr)}>
              {qr ? 'Hide QR' : 'Show QR'}
            </button>
          </div>
          {qr && (
            <div className="engine-qr">
              <QrCode text={invite.uri} />
            </div>
          )}
          {!picker && (
            <p className="engine-hint" title="This networking version picks the way itself.">
              Update networking to pick how it connects.
            </p>
          )}
        </div>
      ) : error ? null : ready ? (
        <div className="engine-qr engine-preparing">
          <DelayedLoader label="Making a link" delayMs={0} />
        </div>
      ) : (
        <Preparing helper={status.helper} ready={ready} />
      )}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
    </div>
  )
}

