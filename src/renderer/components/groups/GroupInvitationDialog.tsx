import { useEffect, useMemo, useRef, useState } from 'react'
import type { InviteRequest, MemberInvite } from '../../../shared/groups'
import { qrSvgPath } from '../../lib/plusQr'
import { type GroupView, type InviteOperation, useGroupsStore } from '../../stores/groupsStore'
import { CopyButton } from '../settings/IconButtons'
import { Modal } from '../ui/Modal'

const id = () => crypto.randomUUID().replaceAll('-', '')
const groups = useGroupsStore.getState
type Notice = 'pending' | 'expired' | 'revoked' | 'unavailable'

function InviteQR({ locator }: { locator: string }) {
  const qr = useMemo(() => {
    try {
      return qrSvgPath(locator)
    } catch {
      return null
    }
  }, [locator])
  if (!qr) return <p role="status">This link is too long for a QR code. Copy the link instead.</p>
  return (
    <svg
      role="img"
      aria-label="Group invitation QR code"
      width={208}
      height={208}
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      shapeRendering="crispEdges"
    >
      <rect width={qr.size} height={qr.size} fill="white" />
      <path d={qr.path} fill="black" />
    </svg>
  )
}

export function GroupInvitationDialog({ view }: { view: GroupView }) {
  const { groupId, name, myMemberId } = view.group
  const port = useGroupsStore((s) => s.invitations)
  const operation = useGroupsStore((s) => s.invitationOps.get(groupId))
  const [confirmed, setLink] = useState<MemberInvite>()
  const link = operation?.status === 'ready' ? confirmed : undefined
  const [notice, setNotice] = useState<Notice>(operation ? 'unavailable' : 'pending')
  const [now, setNow] = useState(Date.now)
  const [qr, setQR] = useState(false)
  const generation = useRef(0)
  const field = useRef<HTMLInputElement>(null)
  const revoking = operation?.request.action === 'invite.revoke'
  const waiting = !!operation?.retryAt && operation.retryAt > now
  const phase = operation?.status === 'ready' && !link ? 'pending' : (operation?.status ?? notice)
  function current() {
    return groups().panel === 'invite' && groups().invitations === port && port?.allowed(view)
  }
  function close() {
    generation.current++
    if (groups().view === view && groups().panel === 'invite') groups().show(null)
  }
  // A dismissed attempt may still settle its retry policy, never a link.
  // A new connection, lost authority or another attempt retires it entirely.
  function replace(previous: InviteOperation | undefined, next?: InviteOperation) {
    const state = groups()
    if (state.invitations !== port || state.invitationOps.get(groupId) !== previous) return false
    const invitationOps = new Map(state.invitationOps)
    if (next) invitationOps.set(groupId, Object.freeze(next))
    else invitationOps.delete(groupId)
    useGroupsStore.setState({ invitationOps })
    return true
  }
  function end(op: InviteOperation, next: Notice) {
    if (!replace(op)) return
    setLink(undefined)
    setNotice(next)
  }
  async function send(revoke?: MemberInvite) {
    if (!port || !current()) return close()
    if (operation && operation.memberId !== myMemberId) return end(operation, 'unavailable')
    if (operation && operation.expires <= Date.now()) return end(operation, 'expired')
    if (
      operation?.status === 'pending' ||
      operation?.status === 'unavailable' ||
      (operation?.retryAt && Date.now() < operation.retryAt)
    )
      return
    const expires = revoke?.expires ?? operation?.expires ?? Date.now() + 86400000
    const request: InviteRequest = revoke
      ? { groupId, opId: id(), action: 'invite.revoke', inviteId: revoke.inviteId }
      : (operation?.request ?? {
          groupId,
          opId: id(),
          action: 'invite.issue',
          purpose: 'member',
          expires
        })
    const op: InviteOperation = {
      memberId: myMemberId,
      request: Object.freeze(request),
      expires,
      status: 'pending'
    }
    if (!replace(operation, op)) return
    const token = ++generation.current
    const visible = () => token === generation.current && current()
    setLink(undefined)
    setQR(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        port.send(view, op.request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error()), 10000)
        })
      ])
      if (!visible()) {
        replace(op, { ...op, status: 'retry' })
        return
      }
      if (op.expires <= Date.now()) return end(op, 'expired')
      if (op.request.action === 'invite.revoke') {
        if (!('revision' in result) || !result.revision) throw new Error()
        end(op, 'revoked')
        return
      }
      if (
        !('locator' in result) ||
        result.groupId !== groupId ||
        result.purpose !== 'member' ||
        typeof result.inviteId !== 'string' ||
        !result.inviteId ||
        !Number.isSafeInteger(result.expires) ||
        result.expires > op.expires ||
        typeof result.locator !== 'string' ||
        result.locator.length > 4096 ||
        !/^mousse:\/\/spaces\/join#msj2_[A-Za-z0-9_-]+$/.test(result.locator)
      ) {
        end(op, 'unavailable')
        return
      }
      if (result.expires <= Date.now()) return end(op, 'expired')
      if (replace(op, { ...op, status: 'ready', expires: result.expires })) setLink(result)
    } catch (error) {
      const { code, canRetry, retryAfterMs } =
        (error as { code?: string; canRetry?: boolean; retryAfterMs?: number } | null) ?? {}
      if (code === 'access_denied' || code === 'forbidden') {
        if (replace(op) && visible()) {
          setNotice('unavailable')
          void groups().refresh()
        }
        return
      }
      const retry =
        canRetry ??
        (!code ||
          [
            'offline',
            'disconnected',
            'timeout',
            'busy',
            'storage_unavailable',
            'rate_limited',
            'stale_revision'
          ].includes(code))
      const delay =
        typeof retryAfterMs === 'number' && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0
      const recorded = replace(op, {
        ...op,
        status: retry ? 'retry' : 'unavailable',
        retryAt: retry && delay ? Math.min(op.expires, Date.now() + delay) : undefined
      })
      if (recorded && code === 'stale_revision' && visible()) void groups().refresh()
    } finally {
      clearTimeout(timer)
    }
  }
  useEffect(() => {
    // Only a new request or an explicitly reopened confirmed issue starts
    // here. Uncertain requests always require a manual retry.
    const token = generation.current
    queueMicrotask(() => {
      if (token === generation.current && (!operation || operation.status === 'ready')) void send()
    })
    return () => {
      generation.current++
    }
  }, [view])
  useEffect(() => {
    if (!operation) return
    const expiry = setTimeout(
      () => end(operation, 'expired'),
      Math.max(0, operation.expires - Date.now())
    )
    const retry =
      operation.retryAt && waiting
        ? setTimeout(() => setNow(Date.now()), Math.max(0, operation.retryAt - Date.now()))
        : undefined
    return () => {
      clearTimeout(expiry)
      clearTimeout(retry)
    }
  }, [operation, now, waiting])
  return (
    <Modal
      open
      title="Invite people"
      className="group-dialog group-invitation"
      onClose={close}
      keepOnBackdrop
      footer={
        <>
          <button className="settings-btn" onClick={close}>
            Done
          </button>
          {link && (
            <>
              <button className="settings-btn danger" onClick={() => void send(link)}>
                Revoke link
              </button>
              <button
                className="settings-btn"
                aria-pressed={qr}
                onClick={() => (current() && Date.now() < link.expires ? setQR(!qr) : close())}
              >
                {qr ? 'Hide QR' : 'Show QR'}
              </button>
              <label className="invite-copy">
                Copy link
                <CopyButton
                  label="Copy link"
                  announce
                  text={async () => (current() && Date.now() < link.expires ? link.locator : '')}
                  onFailed={() => {
                    if (current() && Date.now() < link.expires) field.current?.select()
                    else close()
                  }}
                />
              </label>
            </>
          )}
          {phase === 'retry' && (
            <button
              className="settings-btn ui-btn-primary"
              disabled={waiting}
              onClick={() => void send()}
            >
              {revoking ? 'Try revoking again' : 'Try creating the link again'}
            </button>
          )}
        </>
      }
    >
      <strong>{name}</strong>
      {phase === 'pending' && <p role="status">{revoking ? 'Revoking link…' : 'Creating link…'}</p>}
      {phase === 'retry' && (
        <p role="alert">
          {revoking ? 'Could not confirm revocation.' : 'Could not confirm link creation.'}
          {waiting && ' Please wait before trying again.'}
        </p>
      )}
      {phase === 'revoked' && <p role="status">Link revoked.</p>}
      {phase === 'expired' && <p role="alert">This link has expired.</p>}
      {phase === 'unavailable' && <p role="alert">This invitation is unavailable.</p>}
      {link && (
        <>
          <label>
            Invite link
            <input
              ref={field}
              readOnly
              aria-label="Invite link"
              value={link.locator}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <p>One use · Expires {new Date(link.expires).toLocaleString()}</p>
          <p>An admin must approve the request to join.</p>
          {qr && <InviteQR locator={link.locator} />}
        </>
      )}
    </Modal>
  )
}
