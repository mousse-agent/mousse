import { useCallback, useEffect, useRef, useState } from 'react'
import type { PendingTransferOffer, TransferOfferResult } from '../../../shared/groups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { usePrivateHere } from '../../stores/groupPermissions'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { PersonFace } from './GroupFace'

/** What a handover ends. It says neither that this comes back nor what becomes of what was read before. */
const stops = (privately: 'yes' | 'unknown') =>
  (privately === 'yes' ? 'Changing owners stops private conversations in this Group.' : 'Can’t check whether this Group has private conversations. If it does, changing owners stops them.') +
  ' You won’t be able to open them or send new replies here'

/**
 * Ownership transfer controls in Group info (Rule 7: shown only when the client advertises the transfer ops).
 * Owners can pick a member and click Transfer; successors see "Accept ownership?" and sign in-band.
 */
export function GroupTransfer({ view }: { view: GroupView }) {
  const { group } = view
  const transfer = useGroupsStore((s) => s.transfer)
  const transferSignal = useGroupsStore((s) => s.transferSignal)
  const online = useGroupsStore((s) => s.online)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [active, setActive] = useState<TransferOfferResult | null>(null)
  // An offer whose reply was lost (or that outlived a closed panel): read back by status, never resent.
  const [frozen, setFrozen] = useState(() => useGroupsStore.getState().frozenTransfer(group.groupId))
  const [offers, setOffers] = useState<PendingTransferOffer[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const groupId = group.groupId
  const isOwner = group.role === 'owner'
  // Only a Group that has private conversations now can lose them: whoever hands it over, or takes it, is told.
  // One that has them may not be able to say so now. That is told too, never left out.
  const privately = usePrivateHere(groupId)
  const candidates = group.members.filter((m) => m.memberId !== group.myMemberId)

  const waitingOpId = active ? (active.state === 'offered' ? active.opId : null) : (frozen?.opId ?? null)
  const successorId = active?.successorMemberId ?? frozen?.successorMemberId

  const checkStatus = useCallback(async () => {
    if (!transfer || !waitingOpId) return
    setBusy(true)
    setError('')
    try {
      const next = await useGroupsStore.getState().transferStatus(view, waitingOpId)
      setActive(next)
      setFrozen(undefined)
      if (next.state === 'committed') {
        setPickerOpen(false)
        await useGroupsStore.getState().reread()
      }
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'unknown_operation') {
        setFrozen(undefined)
        setActive(null)
      }
      setError(
        code === 'unknown_operation'
          ? 'The transfer didn’t start. Try again.'
          : code === 'uncertain'
            ? 'Can’t confirm this yet. Check status again.'
            : 'Could not check transfer status. Try again.'
      )
    } finally {
      setBusy(false)
    }
  }, [transfer, waitingOpId, view])

  const loadPending = useCallback(async () => {
    if (!transfer || isOwner) {
      setOffers([])
      return
    }
    try {
      const listed = await useGroupsStore.getState().transferPending(groupId)
      setOffers(listed)
    } catch {
      setOffers([])
    }
  }, [transfer, isOwner, groupId])

  useEffect(() => {
    setActive(null)
    setFrozen(useGroupsStore.getState().frozenTransfer(groupId))
    setPickerOpen(false)
    setError('')
  }, [groupId])

  useEffect(() => {
    void loadPending()
  }, [loadPending, transferSignal, group.revision])

  // Latest checkStatus without making the effects below re-run on every reply.
  const checkRef = useRef(checkStatus)
  checkRef.current = checkStatus

  useEffect(() => {
    if (waitingOpId && transferSignal > 0) void checkRef.current()
  }, [transferSignal, waitingOpId])


  if (!transfer) return null
  const disabled = busy || !online

  if (isOwner) {
    if (!candidates.length && !active && !frozen) return null
    const targetName = group.members.find((m) => m.memberId === successorId)?.name ?? 'member'
    const waiting = waitingOpId !== null

    async function sendOffer(successorMemberId: string) {
      if (busy) return
      setBusy(true)
      setError('')
      try {
        const result = await useGroupsStore.getState().transferOffer(view, successorMemberId)
        setActive(result)
        if (result.state === 'committed') {
          setPickerOpen(false)
          await useGroupsStore.getState().reread()
        }
      } catch (err) {
        const code = (err as { code?: string })?.code
        setActive(null)
        // Any unsettled failure (a lost reply or a dropped pipe) is read back by status, never resent.
        const lost = useGroupsStore.getState().frozenTransfer(groupId)
        setFrozen(lost)
        setError(
          lost || code === 'uncertain'
            ? 'Can’t confirm this yet. Check status again.'
            : code === 'stale_revision'
              ? 'Group changed. Refresh and try again.'
              : 'Could not start ownership transfer. Try again.'
        )
      } finally {
        setBusy(false)
      }
    }

    return (
      <>
        <SettingsGroup title="Ownership">
          {waiting ? (
            <SettingsRow
              title={'Transferring to ' + targetName}
              description="Waiting for acceptance (60s window once accepted)."
              control={
                <button
                  className="settings-btn"
                  disabled={disabled}
                  onClick={() => void checkStatus()}
                >
                  Check status
                </button>
              }
            />
          ) : active?.state === 'expired' ? (
            <SettingsRow
              title="Transfer expired, try again."
              control={
                <button
                  className="settings-btn"
                  disabled={disabled}
                  onClick={() => {
                    useGroupsStore.getState().forgetTransfer(groupId)
                    setFrozen(undefined)
                    setActive(null)
                    setPickerOpen(true)
                  }}
                >
                  Try again
                </button>
              }
            />
          ) : (
            <SettingsRow
              title="Group owner"
              control={
                <button
                  className="settings-btn"
                  disabled={disabled}
                  onClick={() => {
                    setError('')
                    setPickerOpen(true)
                  }}
                >
                  Transfer ownership…
                </button>
              }
            />
          )}
          {error && <p role="alert">{error}</p>}
        </SettingsGroup>
        {pickerOpen && (
          <Modal
            open
            title="Transfer ownership"
            className="group-dialog"
            closeDisabled={busy}
            onClose={() => {
              if (!busy) setPickerOpen(false)
            }}
          >
            {waiting ? (
              <>
                <p role="status">
                  Waiting for {targetName} to accept ownership of {group.name}…
                </p>
                <button
                  className="settings-btn"
                  disabled={disabled}
                  onClick={() => void checkStatus()}
                >
                  Check status
                </button>
              </>
            ) : active?.state === 'expired' ? (
              <>
                <p role="alert">Expired, try again.</p>
                <button
                  className="settings-btn"
                  disabled={disabled}
                  onClick={() => {
                    useGroupsStore.getState().forgetTransfer(groupId)
                    setFrozen(undefined)
                    setActive(null)
                  }}
                >
                  Try again
                </button>
              </>
            ) : (
              <>
                <p>Choose the member who will become the owner of {group.name}. You will become an admin.</p>
                {privately !== 'no' && <p>{stops(privately)}.</p>}
                <SettingsGroup>
                  {candidates.map((m) => (
                    <SettingsRow
                      key={m.memberId}
                      leading={<PersonFace person={m} group={group} />}
                      title={m.name}
                      description={m.role}
                      control={
                        <button
                          className="settings-btn"
                          aria-label={'Transfer to ' + m.name}
                          disabled={disabled}
                          onClick={() => void sendOffer(m.memberId)}
                        >
                          Transfer
                        </button>
                      }
                    />
                  ))}
                </SettingsGroup>
              </>
            )}
            {error && <p role="alert">{error}</p>}
          </Modal>
        )}
      </>
    )
  }

  if (!offers.length) return null

  async function accept(offer: PendingTransferOffer) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await useGroupsStore.getState().transferAccept(view, offer.transferId)
      if (result.state === 'expired') {
        setError('Expired, try again.')
        await loadPending()
      } else {
        setOffers((prev) =>
          prev.map((o) =>
            o.transferId === offer.transferId
              ? { ...o, state: 'accepted', acceptanceExpires: result.expires }
              : o
          )
        )
      }
    } catch (err) {
      const code = (err as { code?: string })?.code
      setError(
        code === 'expired'
          ? 'Expired, try again.'
          : 'Could not accept ownership. Try again.'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsGroup title="Ownership transfer">
      {offers.map((offer) => {
        const from =
          group.members.find((m) => m.memberId === offer.fromMemberId)?.name ?? 'The owner'
        const accepted = offer.state === 'accepted'
        return (
          <SettingsRow
            key={offer.transferId}
            title="Accept ownership?"
            description={
              accepted
                ? 'Accepted. Waiting for ' + from + ' to complete the transfer…'
                : from + ' offered to transfer ownership of ' + group.name + '.'
            }
            control={
              accepted ? null : (
                <button
                  className="settings-btn ui-btn-primary"
                  disabled={disabled}
                  onClick={() => void accept(offer)}
                >
                  Accept ownership
                </button>
              )
            }
          />
        )
      })}
      {privately !== 'no' && <p>{stops(privately)}, and as the new owner you don’t get earlier private messages.</p>}
      {error && <p role="alert">{error}</p>}
    </SettingsGroup>
  )
}
