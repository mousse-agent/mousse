import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { INTEGRATION_CAPABILITY } from '../../../shared/integrationPlatform'
import { revisionFromValue } from '../../integrations/revision'
import type { DomainConnectionContext, TrustedProfileBinding } from '../../protocol/domainRegistry'
import type { CalendarApprovalSource } from './managedCalendar'
import type { CalendarIdentity } from './calendarSettings'
import type { GoogleCalendarOffer } from './calendarCatalogue'

type Approval = NonNullable<ReturnType<CalendarApprovalSource>>
type Installation = Omit<Approval, 'openExternal' | 'consumeOwnerAction' | 'revoke' | 'pickClient'> & {
  google?: GoogleCalendarOffer
}
/** Authenticated installation projection only. This never accepts renderer or CLI configuration. */
export type CalendarInstallations = (identity: CalendarIdentity) => Installation | undefined

type Action = {
  connection: DomainConnectionContext
  binding: TrustedProfileBinding
  groupId: string
  toolId: string
  kind: 'connect' | 'disconnect'
  consumed?: { installationId: string; issuer: string; signal: AbortSignal }
  reserved?: boolean
  picked?: boolean
  opened?: boolean
  ended: boolean
}

const actions = new AsyncLocalStorage<Action>()
const pending = new Map<string, { action: Action; finish(opened: boolean): void }>()

function current(a: Action) {
  const c = a.connection
  return !a.ended && c.clientType === 'gui' && !c.bridgeCaller && c.lifetime && !c.lifetime.aborted &&
    c.binding?.profileId === a.binding.profileId && c.binding.epoch === a.binding.epoch &&
    !a.consumed?.signal.aborted
}

/** Called after the local window, profile and Group method have been admitted. */
export async function calendarAction<T>(connection: DomainConnectionContext, binding: TrustedProfileBinding,
  kind: Action['kind'], groupId: string, toolId: string, run: () => Promise<T>) {
  const action: Action = { connection, binding: { ...binding }, groupId, toolId, kind, ended: false }
  try { return await actions.run(action, run) } finally { action.ended = true }
}

export function calendarBrowserResult(connection: DomainConnectionContext, attemptId: string, opened: boolean) {
  const item = pending.get(attemptId)
  if (!item || !current(item.action) || connection.clientType !== 'gui' || connection.bridgeCaller ||
      connection.id !== item.action.connection.id || connection.lifetime !== item.action.connection.lifetime ||
      connection.binding?.profileId !== item.action.binding.profileId ||
      connection.binding.epoch !== item.action.binding.epoch) return false
  pending.delete(attemptId)
  item.finish(opened)
  return true
}

function denied(): never { throw new Error('Calendar authorization unavailable') }

async function browser(url: string) {
  const a = actions.getStore()
  if (!a?.consumed || !current(a) || !a.reserved || a.kind !== 'connect' || a.opened ||
      !a.connection.emitConnectionEvent || !a.connection.capabilities.has(INTEGRATION_CAPABILITY)) denied()
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.origin !== a.consumed.issuer || target.username ||
      target.password || url.length > 16_384) denied()
  a.opened = true
  const attemptId = randomUUID()
  const signal = AbortSignal.any([a.connection.lifetime!, a.consumed.signal, AbortSignal.timeout(15_000)])
  let finish!: (opened: boolean) => void
  const result = new Promise<boolean>(resolve => { finish = resolve })
  pending.set(attemptId, { action: a, finish })
  const abort = () => finish(false)
  signal.addEventListener('abort', abort, { once: true })
  try {
    await a.connection.emitConnectionEvent('mcp.auth-url', { installationId: a.toolId, attemptId, url }, signal)
    if (!await result || signal.aborted || !current(a)) denied()
  } finally {
    pending.delete(attemptId)
    signal.removeEventListener('abort', abort)
  }
}

export function daemonCalendarOwner(installations?: CalendarInstallations,
  picker?: (signal: AbortSignal) => Promise<string | undefined>): CalendarApprovalSource {
  const scopes = new WeakMap<Installation, Approval>()
  return identity => {
    const entry = installations?.({ ...identity })
    if (!entry || entry.lifetime.aborted || entry.ownerId !== identity.owner ||
        entry.profileId !== identity.profileId || entry.groupId !== identity.groupId) return
    const prior = scopes.get(entry)
    if (prior) return prior
    const { profileId, groupId, ownerId, isolatedProfileId } = entry
    const scope: Approval = {
      ...entry, active: (p, g, id) => entry.active(p, g, id), openExternal: browser,
      pickClient: entry.google && picker ? async signal => {
        const a = actions.getStore()
        const google = entry.google
        if (!google || !a?.consumed || !current(a) || !a.reserved || a.picked || a.opened ||
            a.kind !== 'connect' || a.binding.profileId !== profileId || a.groupId !== groupId ||
            a.consumed.installationId !== google.installationId || !google.current() || signal.aborted) return
        a.picked = true
        const live = AbortSignal.any([signal, google.lifetime, a.consumed.signal, a.connection.lifetime!])
        const result = await picker(live)
        if (!live.aborted && current(a) && google.current()) return result
      } : undefined,
      consumeOwnerAction(kind, id, signal) {
        const a = actions.getStore()
        if (!a || !current(a) || signal.aborted || a.consumed || a.kind !== kind ||
            a.binding.profileId !== profileId || a.groupId !== groupId) return false
        const server = entry.servers.find(row => row.installationId === id)
        const provider = entry.catalogue.find(row => row.installationId === id)
        const google = entry.google
        if (!entry.active(profileId, groupId, isolatedProfileId) ||
            (google ? google.installationId !== id || !google.current() : !server || !provider)) return false
        const issuer = google ? 'https://accounts.google.com' : provider!.issuer
        const revision = google ? google.record.sha256 : server!.configRevision
        if (a.toolId !== revisionFromValue(['group-calendar-provider',
          profileId, groupId, isolatedProfileId, ownerId, id, revision, issuer])) return false
        a.consumed = { installationId: id, issuer: new URL(issuer).origin,
          signal: AbortSignal.any([signal, entry.lifetime]) }
        return true
      },
      revoke(id) {
        // The operation is now durably reserved. GroupService has already
        // invalidated workers, and isolatedSignIn removes the sealed grant next.
        const a = actions.getStore()
        if (!a || !current(a) || a.reserved || a.consumed?.installationId !== id) denied()
        a.reserved = true
      }
    }
    scopes.set(entry, scope)
    return scope
  }
}
