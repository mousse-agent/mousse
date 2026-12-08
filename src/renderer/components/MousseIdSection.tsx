import { useEffect, useRef, useState } from 'react'
import type { PlusEnrollmentRequestView } from '../../shared/net'
import { decideEnrollmentRequest, formatMatchCode, listEnrollmentRequests } from '../lib/plusEnrollment'
import { SettingsRow } from './settings/SettingsRow'
import { Check, Smartphone, X } from '../lib/icons'

const message = (cause: unknown) => String((cause as Error | null)?.message ?? cause)

/**
 * Phones waiting to join through Mousse ID (issue #98), read while `enabled`. The daemon polls the
 * Mousse ID mailbox; this only reads its cache. `decide` approves or denies one and drops its row.
 */
export function useEnrollmentRequests(enabled: boolean, onApproved: () => void) {
  const [requests, setRequests] = useState<PlusEnrollmentRequestView[]>([])
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!enabled) {
      setRequests([])
      return
    }
    let active = true
    const load = () =>
      listEnrollmentRequests()
        .then((value) => { if (active) setRequests(value) })
        .catch(() => undefined)
    void load()
    const timer = setInterval(() => void load(), 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [enabled])
  const decide = async (id: string, approve: boolean) => {
    setBusy(true)
    setError('')
    try {
      await decideEnrollmentRequest(id, approve)
      if (!alive.current) return
      setRequests((rows) => rows.filter((row) => row.id !== id))
      if (approve) onApproved()
    } catch (cause) {
      if (alive.current) setError(message(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return { requests, busy, error, decide }
}

/** A join request at the top of My devices, answered with Deny or Approve. */
export function EnrollmentRequestRow({ row, busy, onDecide }: {
  row: PlusEnrollmentRequestView
  busy: boolean
  onDecide: (approve: boolean) => void
}) {
  return (
    <SettingsRow
      leading={<Smartphone size={16} />}
      title={`${row.deviceName} wants to join`}
      description={<>Match code <strong>{formatMatchCode(row.matchCode)}</strong> · approve only if the {row.kind === 'computer' ? 'computer' : 'phone'} shows it</>}
      control={
        <>
          <button type="button" className="settings-btn" disabled={busy} onClick={() => onDecide(false)}><X size={14} />Deny</button>
          <button type="button" className="settings-btn" disabled={busy} data-mousse-decision="" onClick={() => onDecide(true)}>
            <Check size={14} className="settings-status-ok" />Approve
          </button>
        </>
      }
    />
  )
}
