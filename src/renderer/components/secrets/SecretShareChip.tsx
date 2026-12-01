import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { Lock } from '../../lib/icons'
import { secretShareStatus, secretShareTitle, type SecretShareState, type SecretShareView } from '../../../shared/secform'
import { errorMessage } from '../../lib/errorText'
import type { SecretsClient } from '../../services/secretsClient'

/** What a chat that shows `/secform` chips knows: each form's state now, and Revoke. */
export interface SecretShares {
  get(shareId: string): SecretShareView | undefined
  revoke(shareId: string): Promise<void>
}

export const SecretSharesContext = createContext<SecretShares | null>(null)

/**
 * The thread's (or bot chat's) shared secrets, read from the computer that keeps them when the chat opens and whenever
 * that computer says they changed. Values never come here: only names, times and states.
 */
export function useSecretShares(threadId: string | null | undefined, client: SecretsClient): SecretShares & { refresh(): void } {
  const [shares, setShares] = useState<SecretShareView[]>([])
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((value) => value + 1), [])

  useEffect(() => {
    if (!threadId) {
      setShares([])
      return
    }
    let live = true
    client.shares(threadId).then(
      (next) => { if (live) setShares(next) },
      () => { if (live) setShares([]) }
    )
    return () => { live = false }
  }, [client, threadId, generation])

  useEffect(() => {
    const off = window.mousse?.orchestrator?.onSecretSharesChanged?.((payload) => {
      if (payload.threadId === threadId) refresh()
    })
    return () => off?.()
  }, [threadId, refresh])

  return useMemo(() => ({
    get: (shareId: string) => shares.find((share) => share.shareId === shareId),
    revoke: async (shareId: string) => {
      if (!threadId) return
      const next = await client.revokeShare(threadId, shareId)
      setShares((current) => current.map((share) => (share.shareId === shareId ? next : share)))
    },
    refresh
  }), [shares, threadId, client, refresh])
}

/** A minute is the finest the chip says ("expires in 40 minutes"), so it is read again each minute. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** Its state now: a form past its end reads expired before the computer that keeps it has swept it. */
function stateAt(share: SecretShareView, now: number): SecretShareState {
  if (share.state === 'saved' && share.expiresAt && Date.parse(share.expiresAt) <= now) return 'expired'
  return share.state
}

/**
 * "Shared 2 secrets: GITHUB_TOKEN, DB_PASS · expires in 1 day  Revoke": the line a `/secform` leaves in the chat, saved,
 * expired or revoked. Names only; a chat that does not know the form's state yet shows its names.
 */
export function SecretShareChip({ shareId, names }: { shareId: string; names: readonly string[] }) {
  const shares = useContext(SecretSharesContext)
  const share = shares?.get(shareId)
  const now = useMinute()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shown = share?.names.length ? share.names : names
  // A bot chat's line names nothing itself: it waits for the form's names.
  if (!shown.length) return null
  const state = share ? stateAt(share, now) : undefined
  return (
    <p className={`secret-share-chip${state && state !== 'saved' ? ' is-ended' : ''}`} data-testid="secret-share-chip" data-state={state ?? 'unknown'} role="note">
      <Lock size={13} aria-hidden="true" />
      <span className="secret-share-chip-title">{secretShareTitle(shown)}</span>
      {share && state && <span className={`secret-share-chip-status is-${state}`}>· {secretShareStatus({ ...share, state }, now)}</span>}
      {share && state === 'saved' && shares && (
        <button
          type="button"
          className="secret-share-chip-revoke"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError(null)
            shares.revoke(shareId).catch((failure) => setError(errorMessage(failure) || 'That did not work. Try again.')).finally(() => setBusy(false))
          }}
        >
          Revoke
        </button>
      )}
      {error && <span className="secret-request-error" role="alert">{error}</span>}
    </p>
  )
}
