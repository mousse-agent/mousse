import { isDeepStrictEqual } from 'node:util'
import type { McpServerConfig, McpToolDescriptor } from '../../../shared/integrations'
import { revisionFromValue } from '../../integrations/revision'
import { calendarPin, type CalendarCall } from '../abilities'
import { googleCalendarApi } from '../abilities/googleCalendarApi'
import type { GoogleCalendarOffer } from './calendarCatalogue'
import { calendarResourceId } from './isolatedSignIn'
import type { IsolatedToolScope } from './isolatedTools'

function requireGoogle(ok: unknown): asserts ok {
  if (!ok) throw new Error('Group calendar unavailable')
}

function schema(properties: Record<string, unknown>) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties }
}

/** The approval describes the fixed Group adapter. Its server metadata is
 * deliberately unusable as a connection, even if the offer disappears. */
export function googleCalendarTool(offer: GoogleCalendarOffer, kind: CalendarCall['ability'], generation: string) {
  const { record, installationId, isolatedProfileId: profileId } = offer
  requireGoogle(installationId && profileId && typeof generation === 'string' && generation.trim() &&
    (kind === 'free_busy' || kind === 'create_event') && !offer.lifetime.aborted && offer.current() === true &&
    record.extensionId === 'mousse.google-calendar' && record.manifest.id === record.extensionId &&
    record.version === '1.0.1' && record.manifest.version === record.version && record.status === 'ready' &&
    record.trustTier === 'official' && !record.revocation && /^[a-f0-9]{64}$/.test(record.sha256) &&
    Number.isSafeInteger(record.generation) && record.generation > 0)
  const configRevision = revisionFromValue(['group-google-primary-v1', profileId, installationId,
    record.extensionId, record.version, record.sha256, record.generation, generation])
  const server: McpServerConfig = {
    id: installationId, name: 'Google Calendar', installationId, profileId, configRevision,
    source: 'mousse', scope: 'global', transport: 'http', enabled: false, status: 'disabled'
  }
  const toolName = kind === 'free_busy' ? 'gcal_freebusy' : 'gcal_create_event'
  const times = { start: { type: 'integer' }, end: { type: 'integer' } }
  const id = revisionFromValue([configRevision, toolName])
  const tool: McpToolDescriptor = {
    id, toolName, serverId: server.id, serverName: server.name, installationId, profileId, configRevision,
    providerName: 'google_calendar_' + id,
    inputSchema: schema({ calendarId: { type: 'string' }, ...times, ...(kind === 'create_event' && {
      title: { type: 'string' }, invitees: { type: 'array', items: { type: 'string' } }
    }) }),
    outputSchema: kind === 'free_busy' ? schema({ busy: { type: 'array', items: schema(times) } }) :
      schema({ eventId: { type: 'string' } })
  }
  const pin = calendarPin(kind, tool, generation)
  requireGoogle(pin)
  return { pin, tool, server }
}

export function bindGoogleCalendar(scope: IsolatedToolScope, approvals: IsolatedToolScope['approvals'],
  lifetime: AbortSignal) {
  const offer = scope.google
  requireGoogle(offer && offer.isolatedProfileId === scope.isolatedProfileId && approvals.length === 1)
  const { installationId, isolatedProfileId } = offer
  const { calendar, pin, providerCalendarId, server } = approvals[0]
  const generation = pin.grantId
  requireGoogle(generation && providerCalendarId === 'primary' &&
    calendar === calendarResourceId(isolatedProfileId, installationId, providerCalendarId))
  const fixed = googleCalendarTool(offer, pin.kind, generation)
  requireGoogle(isDeepStrictEqual(fixed.pin, pin) && isDeepStrictEqual(fixed.server, server))
  const session = scope.signIn.googleSession(scope, lifetime)
  requireGoogle(session && session.current() === true)
  const active = AbortSignal.any([lifetime, offer.lifetime, session.lifetime])
  const current = () => {
    return !active.aborted && scope.google === offer && session.installationId === installationId &&
      session.generation === generation && isDeepStrictEqual(scope.approvals, approvals) &&
      isDeepStrictEqual(googleCalendarTool(offer, pin.kind, generation).pin, pin) && !active.aborted
  }
  requireGoogle(current())
  return {
    lifetime: active, current, tool: fixed.tool,
    async invoke(call: CalendarCall, signal: AbortSignal, assertDispatchActive: () => void) {
      requireGoogle(call.ability === pin.kind && call.resource === calendar)
      const check = () => {
        signal.throwIfAborted()
        requireGoogle(current())
        assertDispatchActive()
      }
      check()
      const structuredContent = await googleCalendarApi({
        installationId, generation, lifetime: active, current: () => current() && session.current(),
        // Refresh can yield. Re-enter the signed worker fence at the actual POST.
        fetch: (url, init) => session.fetch(url, init, check),
        matchesPrimary: email => session.matchesPrimary(email)
      }, { installationId, generation, calendar, providerCalendarId }, call, signal)
      check()
      return { structuredContent, text: '', content: [], isError: false, provenance: {
        profileId: isolatedProfileId, serverId: server.id, installationId, configRevision: pin.configRevision,
        toolName: pin.toolName, providerName: pin.providerName
      } }
    }
  }
}
