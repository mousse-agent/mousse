import { useEffect, useRef, useState } from 'react'
import type { NetEngineStatus } from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'
import { useEngineStatus } from '../netEngine/useEngineStatus'
import { SettingsRow } from './SettingsRow'

export const PLUS_ADDRESS_DESCRIPTION = 'For testing. Leave empty to use https://api.mousse.work.'

/**
 * Labs → Advanced → Mousse Plus address: the Plus server this profile's networking helper uses, for testing one.
 * Enter or leaving the field saves it (`netEngine.plusAddress`), and the service restarts the helper with it; an
 * address the helper would refuse shows why and changes nothing. While `MOUSSE_NET_PLUS_URL` is set for the service,
 * that wins: the field shows it, read-only.
 */
export function PlusAddressRow() {
  const { status, read } = useEngineStatus()
  return <PlusAddressField status={status} read={read} />
}

export function PlusAddressField({ status, read }: { status: NetEngineStatus | undefined; read: () => void }) {
  const environment = status?.plusAddress?.environment
  const fromStatus = status?.plusAddress?.setting ?? ''
  // What the service holds: from the status, or sooner from the reply to a save, so an edit right after a save is
  // compared with what that save stored and not with a status still on its way.
  const [saved, setSaved] = useState(fromStatus)
  const [draft, setDraft] = useState(fromStatus)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const editing = useRef(false)
  // The saved value comes in with the status, and again after a save or from another window.
  useEffect(() => {
    setSaved(fromStatus)
    if (!editing.current) setDraft(fromStatus)
  }, [fromStatus])

  const save = async () => {
    editing.current = false
    const address = draft.trim()
    if (!status || environment !== undefined || address === saved) {
      setError('')
      return
    }
    setSaving(true)
    setError('')
    try {
      const next = await window.mousse.platformRequest.request<NetEngineStatus>('netEngine.plusAddress', { address })
      const stored = next?.plusAddress ? (next.plusAddress.setting ?? '') : address
      setSaved(stored)
      if (!editing.current) setDraft(stored)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
      read()
    }
  }

  return (
    <SettingsRow
      title="Mousse Plus address"
      anchor="labs-plus-address"
      htmlFor="labs-plus-address"
      description={
        error ? (
          <span className="settings-status-bad" role="alert">{error}</span>
        ) : environment !== undefined ? (
          'Set by MOUSSE_NET_PLUS_URL.'
        ) : (
          PLUS_ADDRESS_DESCRIPTION
        )
      }
      control={
        <input
          id="labs-plus-address"
          className="settings-input"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://…"
          value={environment ?? draft}
          readOnly={environment !== undefined}
          disabled={!status || saving}
          aria-invalid={error ? true : undefined}
          onChange={(event) => {
            editing.current = true
            setDraft(event.currentTarget.value)
          }}
          onBlur={() => void save()}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            } else if (event.key === 'Escape' && (draft !== saved || error)) {
              // The field's own Escape: put the saved value back, without also closing Settings.
              event.preventDefault()
              event.stopPropagation()
              editing.current = false
              setDraft(saved)
              setError('')
            }
          }}
        />
      }
    />
  )
}
