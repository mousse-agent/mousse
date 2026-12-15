import { useEffect, useMemo, useRef, useState } from 'react'
import type { GroupSummary, InviteRequest, MemberInvite } from '../../../shared/groups'
import { qrSvgPath } from '../../lib/plusQr'
import { type GroupView, useGroupsStore } from '../../stores/groupsStore'
import { CopyButton } from '../settings/IconButtons'
import { Modal } from '../ui/Modal'

type Operation = { request: InviteRequest; expires: number; authority: object }
// Remember only the operation for this authorized snapshot, never the link.
// Reopening or retrying reconciles the same issue or revoke.
const operations = new WeakMap<GroupSummary, Operation>()
const id = () => crypto.randomUUID().replaceAll('-', '')
const groups = useGroupsStore.getState
type Phase = 'working' | 'ready' | 'retry' | 'expired' | 'revoked' | 'unavailable'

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
  const { groupId, name } = view.group
  const [link, setLink] = useState<MemberInvite>()
  const [phase, setPhase] = useState<Phase>('working')
  const [qr, setQR] = useState(false)
  const generation = useRef(0)
  const busy = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  // Opening Group info again fetches fresh details, but retains the same
  // authorized list row until a session or access notification replaces it.
  const scope =
    useGroupsStore((s) => s.groups.find((group) => group.groupId === groupId)) ?? view.group
  const previous = operations.get(scope)
  const operation = previous?.authority === groups().invitations ? previous : undefined
  const revoking = operation?.request.action === 'invite.revoke'
  function current() {
    return groups().panel === 'invite' && groups().invitations?.allowed(view)
  }
  function close() {
    generation.current++
    if (groups().view === view && groups().panel === 'invite') groups().show(null)
  }
  function end(next: Phase) {
    operations.delete(scope)
    setLink(undefined)
    setPhase(next)
  }
  async function send(revoke?: MemberInvite) {
    const port = groups().invitations
    if (!port || !current()) return close()
    if (busy.current) return
    const token = ++generation.current
    let op = operation
    if (revoke) {
      op = {
        authority: port,
        request: { groupId, opId: id(), action: 'invite.revoke', inviteId: revoke.inviteId },
        expires: revoke.expires
      }
    } else if (!op) {
      const expires = Date.now() + 86400000
      op = {
        authority: port,
        request: { groupId, opId: id(), action: 'invite.issue', purpose: 'member', expires },
        expires
      }
    }
    if (op.expires <= Date.now()) return end('expired')
    operations.set(scope, op)
    busy.current = true
    setPhase('working')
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
      if (token !== generation.current) return
      if (!current()) return close()
      if (op.request.action === 'invite.revoke') {
        if (!('revision' in result) || !result.revision) throw new Error()
        end('revoked')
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
        end('unavailable')
        return
      }
      if (result.expires <= Date.now()) return end('expired')
      op.expires = result.expires
      setLink(result)
      setPhase('ready')
    } catch (error) {
      if (token !== generation.current) return
      if (!current()) return close()
      const code = (error as { code?: string } | null)?.code
      if (code === 'access_denied' || code === 'forbidden' || code === 'stale_revision') {
        end('unavailable')
        void groups().refresh()
      } else if (
        code &&
        !['offline', 'disconnected', 'timeout', 'busy', 'storage_unavailable'].includes(code)
      )
        end('unavailable')
      else setPhase('retry')
    } finally {
      clearTimeout(timer)
      if (token === generation.current) busy.current = false
    }
  }
  useEffect(() => {
    // Wait for the committed mount, including Strict Mode's effect replay.
    const token = generation.current
    queueMicrotask(() => {
      if (token === generation.current) void send()
    })
    return () => {
      generation.current++
      busy.current = false
    }
  }, [view])
  useEffect(() => {
    if (!link) return
    const token = generation.current
    const timer = setTimeout(
      () => {
        if (generation.current === token) end('expired')
      },
      Math.max(0, link.expires - Date.now())
    )
    return () => clearTimeout(timer)
  }, [link])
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
            <button className="settings-btn ui-btn-primary" onClick={() => void send()}>
              {revoking ? 'Try revoking again' : 'Try creating the link again'}
            </button>
          )}
        </>
      }
    >
      <strong>{name}</strong>
      {phase === 'working' && <p role="status">{revoking ? 'Revoking link…' : 'Creating link…'}</p>}
      {phase === 'retry' && (
        <p role="alert">
          {revoking ? 'Could not confirm revocation.' : 'Could not create the link.'}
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
