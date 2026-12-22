import { useEffect, useState } from 'react'
import { groupedId, type NetEngineJoinCheck, type NetEngineJoinPreview, type NetEngineJoinProbe } from '../../../shared/netEngine/local'
import { useDaemonCall } from '../devices/useDaemonCall'
import { DelayedLoader } from '../ui/DelayedLoader'
import { AlsoLet, CheckIcon } from './pairingParts'
import { JoinRoutes } from './SendLinkParts'
import { cannotUse, linkWays, waysText } from './ways'

/** The other computer, before it says its own name. */
const UNNAMED_HOST = 'the other computer'

/**
 * "Use <name> from here": the ways its link names and whether it answered from here, or why it can't work and what
 * to do (with Check again) before anything is sent. "Also let <name> use this computer", unticked, then Connect.
 *
 * An in-person link that was pasted (not scanned here) may have been swapped on its way, so it asks first:
 * "<name> · <device id> — same as on the other screen?". Connect is the yes: the join goes as a link with that id
 * confirmed, and the helper pairs only if it is the ticket's host's. Cancel goes back.
 */
export function CheckStep({
  ticket,
  host,
  arrival = 'link',
  onJoined,
  onCancel
}: {
  ticket: string
  host?: string
  /** `scan`: read by this computer's own scanner from the other screen. Anything else is a link. */
  arrival?: 'scan' | 'link'
  onJoined: () => void
  onCancel?: () => void
}) {
  // Checking and connecting each have their own call, so a slow check never holds the checkbox.
  const checker = useDaemonCall()
  const checkCall = checker.call
  const { busy, error, call } = useDaemonCall()
  const [preview, setPreview] = useState<NetEngineJoinPreview>()
  const [damaged, setDamaged] = useState(false)
  const [check, setCheck] = useState<NetEngineJoinCheck>()
  const [probe, setProbe] = useState<NetEngineJoinProbe>()
  const [probing, setProbing] = useState(false)
  const [round, setRound] = useState(0)
  const [back, setBack] = useState(false)
  const [share, setShare] = useState<string[]>([])
  const [joining, setJoining] = useState(false)

  useEffect(() => {
    let live = true
    void window.mousse.platformRequest
      .request<NetEngineJoinPreview>('netEngine.join.preview', { ticket })
      .then(
        (value) => {
          if (live) setPreview(value)
        },
        // The daemon refuses a ticket it cannot decode.
        () => {
          if (live) setDamaged(true)
        }
      )
    return () => {
      live = false
    }
  }, [ticket])

  // Read what the link names, then try it from here; Check again does both once more. Nothing is sent to it.
  useEffect(() => {
    let live = true
    setCheck(undefined)
    setProbe(undefined)
    void (async () => {
      const read = await checkCall<NetEngineJoinCheck>('netEngine.join.check', { ticket, arrival })
      if (!live || !read) return
      setCheck(read.value)
      // Nothing is dialled for a link whose host the person has not confirmed yet.
      if (read.value.needsConfirm) return
      if (cannotUse(UNNAMED_HOST, read.value, undefined)) return
      setProbing(true)
      const tried = await checkCall<NetEngineJoinProbe>('netEngine.join.probe', { ticket, arrival })
      if (!live) return
      setProbing(false)
      if (tried) setProbe(tried.value)
    })()
    return () => {
      live = false
      setProbing(false)
      void window.mousse.platformRequest
        .request('netEngine.join.probe.cancel', { ticket })
        .catch(() => undefined)
    }
  }, [ticket, arrival, round, checkCall])

  const name = preview?.name || check?.name || host || UNNAMED_HOST
  // A pasted in-person link: its host's id is compared with the other screen before anything is sent. The id is the
  // one networking here read off the ticket in a check that succeeded; until then nothing can be sent.
  const kind = preview?.kind ?? check?.kind
  const confirming = arrival === 'link' && kind === 1
  const device = check?.hostDevice
  const unread = confirming && !check && !!checker.error && !checker.busy
  const blocked = unread
    ? { why: 'Couldn’t read this link here.', todo: 'Check again, or ask for a new link.' }
    : check
      ? cannotUse(name, check, probe)
      : undefined
  const ways = check ? linkWays(check) : []

  const connect = async () => {
    setJoining(true)
    const answer = await call('netEngine.join', {
      ticket,
      back,
      ...(arrival === 'link' ? { arrival } : {}),
      ...(confirming && device ? { confirmed: device } : {}),
      ...(back && share.length ? { share } : {})
    })
    setJoining(false)
    if (answer) onJoined()
  }

  if (joining)
    return (
      <p role="status" className="settings-muted">
        Waiting for {name} to say yes…
      </p>
    )
  if (damaged)
    return (
      <p role="alert" className="chat-error">
        This link is damaged. Ask for a new one.
      </p>
    )
  if (preview?.own)
    return (
      <p role="alert" className="chat-error">
        This link is from this computer. Open it on the other one.
      </p>
    )
  return (
    <div className="engine-check">
      {confirming && device ? (
        <p
          className="engine-check-title"
          title="On that computer, Add a device shows its ID under the code. Compare all 16 characters. If it differs, the link was changed on its way: Cancel."
        >
          {/* The name is the link's own, which nothing checks; the id is the ticket's host key's. */}
          {name !== UNNAMED_HOST && (
            <>
              {name} <span className="settings-muted">(from the link)</span> ·{' '}
            </>
          )}
          <span className="engine-device-id">{groupedId(device)}</span> — same as on the other screen?
        </p>
      ) : (
        <p className="engine-check-title">Use {name} from here</p>
      )}
      {/* The addresses below say the same with their address, when the link names any. */}
      {ways.length > 0 && !preview?.destinations?.length && (
        <p className="settings-muted" title={probe?.reachable === true ? probe.route : undefined}>
          Connects over {waysText(ways)}
        </p>
      )}
      {preview?.expired && (
        <p role="alert" className="chat-error">
          This code has expired. Make a new one on {name}.
        </p>
      )}
      {blocked ? (
        <div className="engine-check-blocked" role="group" aria-label="Can’t connect">
          <p role="alert" className="engine-check-line">
            <CheckIcon ok={false} />
            <span className="chat-error">{blocked.why}</span>
          </p>
          <p className="settings-muted engine-check-todo">{blocked.todo}</p>
          <button
            type="button"
            className="settings-btn"
            disabled={checker.busy}
            onClick={() => setRound(round + 1)}
          >
            Check again
          </button>
        </div>
      ) : probing ? (
        <DelayedLoader label={`Checking ${name} from here`} />
      ) : probe?.reachable === true ? (
        <p className="engine-check-line" role="status">
          <CheckIcon ok />
          {name} can be reached from this computer
        </p>
      ) : (
        (probe || !check) && (
          <p className="settings-muted" role="status">
            {probe ? 'Couldn’t check from here. Connect still tries.' : 'Reading the code…'}
          </p>
        )
      )}
      <AlsoLet
        name={name}
        checked={back}
        disabled={busy}
        onChange={(next) => {
          setBack(next)
          if (!next) setShare([])
        }}
      />
      {preview && (
        <JoinRoutes
          preview={preview}
          name={name}
          back={back}
          share={share}
          onShare={(route, on) =>
            setShare((list) => (on ? [...list, route] : list.filter((item) => item !== route)))
          }
        />
      )}
      {(error || (checker.error && !unread)) && (
        <p role="alert" className="chat-error">
          {error || checker.error}
        </p>
      )}
      <div className="devices-dialog-actions">
        {confirming && onCancel && (
          <button type="button" className="settings-btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="button"
          className="settings-btn ui-btn-primary"
          disabled={
            busy || !!blocked || !!preview?.expired || (arrival === 'link' && kind === undefined) || (confirming && !device)
          }
          onClick={() => void connect()}
        >
          Connect
        </button>
      </div>
    </div>
  )
}
