import { useCallback, useEffect, useMemo, useState } from 'react'
import type { SecretEntryView } from '../../../shared/secretRequests'
import { createSecretsClient } from '../../services/secretsClient'
import { timeLeft } from '../../../shared/secform'
import { useBotsStore } from '../../stores/botsStore'
import { Lock } from '../../lib/icons'
import { ConfirmRemoveButton } from './IconButtons'
import { MoreDetails, SettingsGroup, SettingsRow } from './SettingsRow'
import { errorMessage } from '../../lib/errorText'

export const SECRETS_HELP =
  "An agent that needs a key, token or password asks for it with a private card in its thread. What you type there goes to Mousse's secret store on this computer, never into the conversation. The agent gets its name and a private file holding it, which only your account on this computer can open: it uses the value in its commands, settings and logins, and never shows it in the thread (any output that holds it is masked). ${secret:NAME} reads it in an MCP server's settings. A secret bound to a service stays with Mousse: the agent gets no file and cannot use it in commands or MCP settings. Keys you save for automations are listed here too. Removing one here deletes it at once; a thread that used it can no longer."

function when(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** "today" for a time earlier today, else the date and time. */
function usedWhen(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toDateString() === new Date(now).toDateString() ? 'today' : when(iso)
}

/**
 * One line on who may use it, how long it is kept and when it was last used: "In “Deploy staging” · expires in 1 day ·
 * single use · not used yet". `botName`: the bot whose chat a `/secform` secret was shared for.
 */
export function secretEntryLine(entry: SecretEntryView, now = Date.now(), botName?: string): string {
  const thread = entry.threadTitle ? `“${entry.threadTitle}”` : 'a deleted thread'
  const who = entry.shareId
    ? botName ?? `In ${thread}`
    : entry.keep === 'key' ? 'Saved key' : entry.threadId ? `Asked for in ${thread}` : 'Saved'
  const parts = [who]
  if (entry.binding) parts.push(entry.binding.unavailable ? 'bound, service unavailable' : `for ${entry.binding.service ?? entry.binding.host}, read only`)
  parts.push(entry.keep === 'thread' ? 'this thread only' : entry.expiresAt ? `expires in ${timeLeft(Date.parse(entry.expiresAt) - now)}` : 'never expires')
  if (entry.singleUse) parts.push('single use')
  const used = usedWhen(entry.lastUsedAt, now)
  parts.push(used ? `last used ${used}` : 'not used yet')
  return parts.join(' · ')
}

/** Settings → Agents → Secrets (#595): the secrets agents asked for and the saved keys, by name; each can be removed. */
export function SecretsSettings() {
  const client = useMemo(() => createSecretsClient(window.mousse?.platformRequest), [])
  const [entries, setEntries] = useState<SecretEntryView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const bots = useBotsStore((state) => state.bots)

  const load = useCallback(() => {
    client.list().then((next) => setEntries(next), () => setEntries([]))
  }, [client])

  useEffect(() => {
    load()
    const off = window.mousse?.orchestrator?.onSecretsChanged?.(load)
    return () => off?.()
  }, [load])

  const remove = async (name: string) => {
    setError(null)
    try {
      await client.remove(name)
      setEntries((current) => current?.filter((entry) => entry.name !== name) ?? current)
    } catch (cause) {
      setError(errorMessage(cause) ?? 'It could not be removed.')
    }
  }

  return (
    <SettingsGroup
      title="Secrets"
      icon={Lock}
      anchor="agents-secrets"
      description={<>
        Keys, tokens and passwords you gave agents, kept on the computer that runs them. Agents use them but never show them in a thread.
        <MoreDetails>{SECRETS_HELP}</MoreDetails>
      </>}
    >
      {entries && entries.length === 0 && <p className="settings-muted">No secrets yet. When an agent needs one, it asks in its thread.</p>}
      {entries?.map((entry) => (
        <SettingsRow
          key={entry.name}
          title={<span className="secret-entry-title"><code>{entry.name}</code>{entry.shareId ? <span className="secret-entry-label">From /secform</span> : entry.label ? <span className="secret-entry-label">{entry.label}</span> : null}</span>}
          description={secretEntryLine(entry, Date.now(), entry.shareId ? bots.find((bot) => bot.homeThreadId && bot.homeThreadId === entry.threadId)?.name : undefined)}
          control={<ConfirmRemoveButton text="Revoke" label={`Revoke ${entry.name}`} confirmLabel="Confirm revoke" onRemove={() => void remove(entry.name)} />}
        />
      ))}
      {error ? <p className="agent-job-limit-error" role="alert">{error}</p> : null}
    </SettingsGroup>
  )
}
