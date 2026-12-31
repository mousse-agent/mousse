import { useEffect, useMemo, useRef, useState } from 'react'
import type { InviteRequest, MemberInvite } from '../../../shared/groups'
import { qrSvgPath } from '../../lib/plusQr'
import {
  type GroupView,
  type InviteOperation,
  type IssuedInvite,
  useGroupsStore
} from '../../stores/groupsStore'
import { CopyButton } from '../settings/IconButtons'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'

const id = () => crypto.randomUUID().replaceAll('-', '')
const groups = useGroupsStore.getState
type Notice = 'pending' | 'expired' | 'revoked' | 'unavailable'
const NO_INVITES: readonly IssuedInvite[] = []

type PendingRevoke = {
  request: Readonly<InviteRequest>
  status: 'pending' | 'retry' | 'unavailable'
  errorCode?: string
  retryAt?: number
}

function inviteRetryMessage(code: string | undefined, revoking: boolean, waiting: boolean) {
  if (code === 'timeout')
    return revoking ? 'Revoking timed out. Try again.' : 'Creating the link timed out. Try again.'
  if (code === 'offline' || code === 'disconnected')
    return "You're offline. Reconnect to manage invite links."
  if (code === 'rate_limited')
    return waiting
      ? 'Too many requests. Please wait before trying again.'
      : 'Too many requests. Try again.'
  if (code === 'busy') return 'Another request is still running. Try again in a moment.'
  return (
    (revoking ? 'Could not confirm revocation.' : 'Could not confirm link creation.') +
    (waiting ? ' Please wait before trying again.' : '')
  )
}

function inviteUnavailableMessage(code: string | undefined) {
  if (code === 'access_denied' || code === 'forbidden')
    return "You don't have permission to invite people to this Group."
  if (code === 'limit') return 'This Group’s server has no room for another invite. Revoke one first.'
  return 'This invitation is unavailable.'
}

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
  const issued = useGroupsStore((s) => s.issuedInvites.get(groupId) ?? NO_INVITES)
  const [confirmed, setLink] = useState<MemberInvite>()
  const link = operation?.status === 'ready' ? confirmed : undefined
  const [notice, setNotice] = useState<Notice>(operation ? 'unavailable' : 'pending')
  const [noticeCode, setNoticeCode] = useState<string>()
  const [pendingRevokes, setPendingRevokes] = useState<ReadonlyMap<string, PendingRevoke>>(
    () => new Map()
  )
  const [now, setNow] = useState(Date.now)
  const [qr, setQR] = useState(false)
  const generation = useRef(0)
  // Pending-row revocations track dialog lifetime separately so send() cannot orphan an in-flight revoke.
  const dialogLife = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const field = useRef<HTMLInputElement>(null)
  const revoking = operation?.request.action === 'invite.revoke'
  const waiting = !!operation?.retryAt && operation.retryAt > now
  const phase = operation?.status === 'ready' && !link ? 'pending' : (operation?.status ?? notice)
  const errorCode = operation?.errorCode ?? noticeCode
  const otherPending = useMemo(
    () =>
      issued.filter(
        (item) =>
          item.memberId === myMemberId && item.expires > now && item.inviteId !== link?.inviteId
      ),
    [issued, myMemberId, now, link?.inviteId]
  )
  /** The newest details of this Group, for this membership, while they allow inviting. */
  function current() {
    const { panel, invitations, view: newest } = groups()
    return panel === 'invite' && invitations === port && newest?.group.groupId === groupId && newest.group.myMemberId === myMemberId && port?.allowed(newest)
      ? newest
      : null
  }
  function close() {
    // A copy that fails after this dialog was closed says nothing about one opened since.
    if (!mounted.current) return
    generation.current++
    dialogLife.current++
    if (groups().view?.group.groupId === groupId && groups().panel === 'invite') groups().show(null)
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
  function end(op: InviteOperation, next: Notice, code?: string) {
    if (!replace(op)) return
    if ((next === 'revoked' || next === 'expired') && op.request.action === 'invite.revoke')
      groups().forgetInvite(groupId, op.request.inviteId)
    setLink(undefined)
    setNotice(next)
    setNoticeCode(code)
  }
  async function send(revoke?: MemberInvite, fresh = false) {
    const shown = current()
    if (!port || !shown) return close()
    const baseOp = fresh ? undefined : operation
    if (baseOp && baseOp.memberId !== myMemberId) return end(baseOp, 'unavailable')
    if (baseOp && baseOp.expires <= Date.now()) return end(baseOp, 'expired')
    if (
      baseOp?.status === 'pending' ||
      baseOp?.status === 'unavailable' ||
      (baseOp?.retryAt && Date.now() < baseOp.retryAt)
    )
      return
    const expires = revoke?.expires ?? baseOp?.expires ?? Date.now() + 86400000
    const request: InviteRequest = revoke
      ? { groupId, opId: id(), action: 'invite.revoke', inviteId: revoke.inviteId }
      : (baseOp?.request ?? {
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
    if (revoke) groups().forgetInvite(groupId, revoke.inviteId)
    const token = ++generation.current
    const visible = () => token === generation.current && current()
    setLink(undefined)
    setNoticeCode(undefined)
    setQR(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        port.send(shown, op.request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(), { code: 'timeout' })), 10000)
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
      if (replace(op, { ...op, status: 'ready', expires: result.expires })) {
        groups().recordInvite(groupId, {
          inviteId: result.inviteId,
          memberId: myMemberId,
          locator: result.locator,
          expires: result.expires
        })
        setLink(result)
      }
    } catch (error) {
      const { code, canRetry, retryAfterMs } =
        (error as { code?: string; canRetry?: boolean; retryAfterMs?: number } | null) ?? {}
      if (code === 'access_denied' || code === 'forbidden') {
        if (replace(op) && visible()) {
          const message = inviteUnavailableMessage(code)
          setNotice('unavailable')
          setNoticeCode(code)
          void groups()
            .refresh()
            .then(() => {
              if (groups().target?.groupId === groupId && !groups().error)
                useGroupsStore.setState({ error: message })
            })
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
        errorCode: code,
        retryAt: retry && delay ? Math.min(op.expires, Date.now() + delay) : undefined
      })
      if (recorded && code === 'stale_revision' && visible()) void groups().reread()
    } finally {
      clearTimeout(timer)
    }
  }
  async function revokePending(item: IssuedInvite) {
    const shown = current()
    if (!port || !shown) return close()
    const existing = pendingRevokes.get(item.inviteId)
    if (
      existing?.status === 'pending' ||
      existing?.status === 'unavailable' ||
      (existing?.retryAt && Date.now() < existing.retryAt)
    )
      return
    const request =
      existing?.request ??
      Object.freeze({
        groupId,
        opId: id(),
        action: 'invite.revoke' as const,
        inviteId: item.inviteId
      })
    const update = (next?: PendingRevoke) => {
      setPendingRevokes((prev) => {
        const copy = new Map(prev)
        if (next) copy.set(item.inviteId, next)
        else copy.delete(item.inviteId)
        return copy
      })
    }
    update({ request, status: 'pending' })
    const life = dialogLife.current
    const visible = () => life === dialogLife.current && current()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        port.send(shown, request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(), { code: 'timeout' })), 10000)
        })
      ])
      if (!visible()) return
      if (!('revision' in result) || !result.revision) throw new Error()
      update()
      groups().forgetInvite(groupId, item.inviteId)
    } catch (error) {
      if (!visible()) return
      const { code, canRetry, retryAfterMs } =
        (error as { code?: string; canRetry?: boolean; retryAfterMs?: number } | null) ?? {}
      if (code === 'access_denied' || code === 'forbidden') {
        update()
        void groups().refresh()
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
      update({
        request,
        status: retry ? 'retry' : 'unavailable',
        errorCode: code,
        retryAt: retry && delay ? Math.min(item.expires, Date.now() + delay) : undefined
      })
      if (code === 'stale_revision') void groups().reread()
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
      dialogLife.current++
    }
  }, [groupId, myMemberId, port])
  useEffect(() => {
    const nextExpiry = Math.min(
      operation ? operation.expires : Infinity,
      ...otherPending.map((item) => item.expires)
    )
    const nextRetry = Math.min(
      operation?.retryAt && waiting ? operation.retryAt : Infinity,
      ...[...pendingRevokes.values()]
        .filter((entry) => entry.retryAt && entry.retryAt > now)
        .map((entry) => entry.retryAt!)
    )
    const timers: ReturnType<typeof setTimeout>[] = []
    if (operation)
      timers.push(
        setTimeout(() => end(operation, 'expired'), Math.max(0, operation.expires - Date.now()))
      )
    else if (Number.isFinite(nextExpiry))
      timers.push(
        setTimeout(() => setNow(Date.now()), Math.max(0, nextExpiry - Date.now()))
      )
    if (Number.isFinite(nextRetry))
      timers.push(
        setTimeout(() => setNow(Date.now()), Math.max(0, nextRetry - Date.now()))
      )
    return () => {
      for (const timer of timers) clearTimeout(timer)
    }
  }, [operation, otherPending, pendingRevokes, now, waiting])
  const canCreateNew = !!link || phase === 'revoked' || phase === 'expired'
  return (
    <Modal
      open
      title="Invite people"
      className="group-dialog group-invitation"
      onClose={close}
      footer={
        <>
          <button className="settings-btn" onClick={close}>
            Done
          </button>
          {canCreateNew && (
            <button className="settings-btn" onClick={() => void send(undefined, true)}>
              New invite link
            </button>
          )}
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
        <p role="alert">{inviteRetryMessage(errorCode, revoking, waiting)}</p>
      )}
      {phase === 'revoked' && <p role="status">Link revoked.</p>}
      {phase === 'expired' && <p role="alert">This link has expired.</p>}
      {phase === 'unavailable' && (
        <p role="alert">{inviteUnavailableMessage(errorCode)}</p>
      )}
      {link && (
        <>
          <label>
            Invite link
            <span className="group-invite-field">
              <input
                ref={field}
                readOnly
                aria-label="Invite link"
                value={link.locator}
                onFocus={(e) => e.target.select()}
              />
              <CopyButton
                label="Copy link"
                announce
                text={async () => (current() && Date.now() < link.expires ? link.locator : '')}
                onFailed={() => {
                  if (current() && Date.now() < link.expires) field.current?.select()
                  else close()
                }}
              />
            </span>
          </label>
          <p>One use · Expires {new Date(link.expires).toLocaleString()}</p>
          <p>An admin must approve the request to join.</p>
          {qr && <InviteQR locator={link.locator} />}
        </>
      )}
      {!!otherPending.length && (
        <div className="group-pending-invites">
          <SettingsGroup title={'Pending invites · ' + otherPending.length}>
            {otherPending.map((item) => {
              const revokeState = pendingRevokes.get(item.inviteId)
              const rowWaiting = !!revokeState?.retryAt && revokeState.retryAt > now
              return (
                <SettingsRow
                  key={item.inviteId}
                  title={'Expires ' + new Date(item.expires).toLocaleString()}
                  description={
                    revokeState?.status === 'pending'
                      ? 'Revoking…'
                      : revokeState?.status === 'retry'
                        ? inviteRetryMessage(revokeState.errorCode, true, rowWaiting)
                        : revokeState?.status === 'unavailable'
                          ? inviteUnavailableMessage(revokeState.errorCode)
                          : 'One use'
                  }
                  control={
                    <>
                      <CopyButton
                        label="Copy pending link"
                        tone="neutral"
                        text={async () =>
                          current() && Date.now() < item.expires ? item.locator : ''
                        }
                      />
                      <button
                        className="settings-btn"
                        disabled={
                          revokeState?.status === 'pending' ||
                          revokeState?.status === 'unavailable' ||
                          rowWaiting
                        }
                        onClick={() => void revokePending(item)}
                      >
                        {revokeState?.status === 'retry' ? 'Try revoking again' : 'Revoke'}
                      </button>
                    </>
                  }
                />
              )
            })}
          </SettingsGroup>
          <p>Pending invites created in this session appear here.</p>
        </div>
      )}
    </Modal>
  )
}
