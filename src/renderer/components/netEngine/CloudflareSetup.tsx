import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { NetEngineCloudflare, NetEngineReach, NetEngineWayReadiness } from '../../../shared/netEngine/local'
import { tunnelUrl } from '../../../shared/netEngine/pairWays'
import { useDaemonCall } from '../devices/useDaemonCall'
import { CopyButton } from '../settings/IconButtons'
import { SettingsRow } from '../settings/SettingsRow'
import { ChoiceRow } from './pairingParts'
import { wayReason } from './ways'

const STATE_TEXT: Record<NetEngineCloudflare['state'], string> = {
  off: 'Disconnected',
  preparing: 'Preparing Cloudflare…',
  sign_in: 'Finish signing in in your browser.',
  connecting: 'Checking your tunnel…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
  failed: 'Needs attention'
}

/**
 * This computer → Cloudflare Tunnel: set one up on the owner's own domain (sign in, then Make link once it runs),
 * or use a tunnel they already run (paste its address here, then Make link).
 */
export function CloudflareSetup({
  connection,
  reach,
  ready,
  onMake
}: {
  connection: NetEngineCloudflare | undefined
  /** Reach this computer as saved: the own tunnel's address and the local origin it points at. */
  reach: NetEngineReach | undefined
  /** The helper runs, so it can say which ways carry a link. */
  ready: boolean
  /** The tunnel runs and the helper carries it: make a code for it. */
  onMake: () => void
}) {
  const { busy, error, call } = useDaemonCall()
  const [own, setOwn] = useState(false)
  const opened = useRef<string | undefined>(undefined)
  const loginUrl = connection?.loginUrl
  useEffect(() => {
    if (!loginUrl || loginUrl === opened.current) return
    opened.current = loginUrl
    void window.mousse.providers?.openLoginUrl?.(loginUrl)
  }, [loginUrl])
  // Once the tunnel runs, the helper says whether a code for the tunnel way would carry it.
  const running = connection?.state === 'connected'
  const [tunnelWay, setTunnelWay] = useState<NetEngineWayReadiness>()
  useEffect(() => {
    setTunnelWay(undefined)
    if (!running) return
    let live = true
    void call<{ ways: NetEngineWayReadiness[] }>('netEngine.routes.available', {}).then((answer) => {
      if (live && answer) setTunnelWay(answer.value.ways.find((item) => item.way === 'tunnel'))
    })
    return () => {
      live = false
    }
  }, [running, connection?.hostname, call])
  // Use my own tunnel needs no Cloudflare connection, so its step stays while the helper restarts.
  const { state = 'off', hostname, message, canForget } = connection ?? ({} as Partial<NetEngineCloudflare>)
  const notCarried = tunnelWay && tunnelWay.state !== 'ready' ? tunnelWay : undefined
  const canMake = state === 'connected' && tunnelWay?.state === 'ready'
  return (
    <div className="engine-choices">
      <div className="engine-choice-list" role="radiogroup" aria-label="Cloudflare Tunnel">
        <ChoiceRow
          selected={!own}
          label="Set one up"
          detail="On a domain you manage in Cloudflare."
          onPick={() => setOwn(false)}
        />
        <ChoiceRow
          selected={own}
          label="Use my own tunnel"
          detail="Paste its https:// address."
          onPick={() => setOwn(true)}
        />
      </div>
      {own ? (
        <OwnTunnel reach={reach} ready={ready} onMake={onMake} />
      ) : !connection ? (
        <p role="status" className="settings-muted">Waiting for networking…</p>
      ) : (
        <>
          {state === 'connected' ? (
            notCarried ? (
              <p role="status" className="settings-muted">
                {hostname ? `${hostname} · ` : ''}
                {wayReason('tunnel', notCarried.reason)}
              </p>
            ) : (
              <p role="status">
                <span className="engine-ready-dot" aria-hidden="true" />
                {hostname ? `${hostname} is running` : STATE_TEXT.connected}
              </p>
            )
          ) : (
            (state !== 'off' || hostname) && (
              <p role="status" className="settings-muted">
                {hostname && state !== 'failed' ? `${hostname} · ` : ''}
                {STATE_TEXT[state]}
              </p>
            )
          )}
          {(error || message) && <p role="alert" className="chat-error">{error || message}</p>}
          <SetupActions
            state={state}
            hostname={hostname}
            loginUrl={loginUrl}
            canForget={canForget}
            busy={busy}
            call={call}
            canMake={canMake}
            onForget={() => void call('netEngine.cloudflare.forget', {})}
            onMake={onMake}
          />
        </>
      )}
    </div>
  )
}

/**
 * Use my own tunnel: its https:// address, saved as a tunnel in Reach this computer, and the local origin to point
 * it at. Make link saves a changed address first, then makes the link once the helper carries the tunnel. Saving the
 * first tunnel restarts the helper; the link then waits until it answers again.
 */
function OwnTunnel({
  reach,
  ready,
  onMake
}: {
  reach: NetEngineReach | undefined
  ready: boolean
  onMake: () => void
}) {
  const { busy, error, call } = useDaemonCall()
  // Reach goes while the helper restarts: the field and the origin keep what it last said.
  const known = useRef(reach)
  if (reach) known.current = reach
  const saved = known.current?.tunnels[0] ? tunnelUrl(known.current.tunnels[0]) : ''
  const [address, setAddress] = useState(saved)
  useEffect(() => setAddress(saved), [saved])
  const [notCarried, setNotCarried] = useState<NetEngineWayReadiness>()
  const [restarting, setRestarting] = useState(false)
  const origin = known.current?.wsPort ? `http://127.0.0.1:${known.current.wsPort}` : undefined
  const make = useRef(onMake)
  make.current = onMake
  const carried = (ways: NetEngineWayReadiness[]) => {
    const way = ways.find((item) => item.way === 'tunnel')
    if (way?.state === 'ready') make.current()
    else setNotCarried(way)
  }
  // After a restart, each status while the helper runs asks again (reach is read anew with each one) until it answers.
  useEffect(() => {
    if (!restarting || !ready) return
    let live = true
    void window.mousse.platformRequest
      .request<{ ways: NetEngineWayReadiness[] }>('netEngine.routes.available', {})
      .then((answer) => {
        if (!live) return
        setRestarting(false)
        carried(answer.ways)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [restarting, ready, reach])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = address.trim()
    setNotCarried(undefined)
    if (value !== saved) {
      const answer = await call<{ restarted?: boolean }>('netEngine.routes.config', { tunnels: [value] })
      if (!answer) return
      if (answer.value?.restarted) return setRestarting(true)
    }
    const answer = await call<{ ways: NetEngineWayReadiness[] }>('netEngine.routes.available', {})
    if (answer) carried(answer.value.ways)
  }
  return (
    <form className="engine-choices" onSubmit={(event) => void submit(event)}>
      <input
        className="settings-input"
        value={address}
        placeholder="https://name.example.com"
        aria-label="Tunnel address"
        autoFocus
        onChange={(event) => {
          setAddress(event.target.value)
          setNotCarried(undefined)
        }}
      />
      {origin && (
        <span className="engine-row-line settings-muted">
          Point it at <code>{origin}</code>
          <CopyButton text={origin} label="Copy local origin" />
        </span>
      )}
      {restarting ? (
        <p role="status" className="settings-muted">
          Restarting networking…
        </p>
      ) : (
        notCarried && (
          <p role="status" className="settings-muted">
            {wayReason('tunnel', notCarried.reason)}
          </p>
        )
      )}
      {error && <p role="alert" className="chat-error">{error}</p>}
      <div className="devices-dialog-actions">
        <button type="submit" className="settings-btn ui-btn-primary" disabled={busy || restarting || !address.trim()}>
          Make link
        </button>
      </div>
    </form>
  )
}

/** The one action for the tunnel's state (Sign in, Make link, Cancel, Stop), with Open Cloudflare and Forget. */
function SetupActions({
  state,
  hostname,
  loginUrl,
  canForget,
  busy,
  call,
  canMake,
  onForget,
  onMake
}: {
  state: NetEngineCloudflare['state']
  hostname?: string
  loginUrl?: string
  canForget?: boolean
  busy: boolean
  call: ReturnType<typeof useDaemonCall>['call']
  /** The helper carries the running tunnel in a code. */
  canMake: boolean
  onForget: () => void
  onMake: () => void
}) {
  const canConnect = state === 'off' || state === 'failed'
  return (
    <div className="devices-dialog-actions">
      {state === 'sign_in' && loginUrl && (
        <button type="button" className="settings-btn" onClick={() => void window.mousse.providers?.openLoginUrl?.(loginUrl)}>
          Open Cloudflare
        </button>
      )}
      {canConnect && canForget && (
        <button type="button" className="settings-btn" disabled={busy} title="The tunnel and its DNS record stay in Cloudflare" onClick={onForget}>
          Forget connection
        </button>
      )}
      {state === 'connected' ? (
        <button type="button" className="settings-btn ui-btn-primary" disabled={!canMake} onClick={onMake}>
          Make link
        </button>
      ) : canConnect ? (
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={busy}
          onClick={() => void call('netEngine.cloudflare.connect', {})}
        >
          {state === 'failed' ? 'Try again' : hostname ? 'Reconnect' : 'Sign in to Cloudflare'}
        </button>
      ) : (
        <button type="button" className="settings-btn" disabled={busy} onClick={() => void call('netEngine.cloudflare.stop', {})}>
          {state === 'reconnecting' ? 'Stop' : 'Cancel'}
        </button>
      )}
    </div>
  )
}

export function CloudflareReachRow({
  connection,
  onSetup
}: {
  connection: NetEngineCloudflare
  onSetup: () => void
}) {
  const { busy, error, call } = useDaemonCall()
  const { state, hostname, message } = connection
  const canConnect = state === 'off' || state === 'failed'
  const signingIn = state === 'sign_in'
  return (
    <SettingsRow
      title="Cloudflare Tunnel"
      description={
        <span className="engine-row-line">
          {hostname && <>{hostname} · </>}
          <span role="status">{STATE_TEXT[state]}</span>
          {(error || message) && <span className="settings-status-warn" role="alert"> · {error || message}</span>}
        </span>
      }
      control={
        <button
          type="button"
          className="settings-btn"
          disabled={busy}
          onClick={canConnect || signingIn ? onSetup : () => void call('netEngine.cloudflare.stop', {})}
        >
          {state === 'connected' || state === 'reconnecting'
            ? 'Stop'
            : signingIn ? 'Continue setup' : canConnect ? 'Set up' : 'Cancel'}
        </button>
      }
    />
  )
}
