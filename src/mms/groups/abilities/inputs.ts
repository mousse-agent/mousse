import { createHash } from 'node:crypto'
import type { ExactInput } from '../../../shared/groupPermissions'
import { stableStringify } from '../../run/json'
import { range, type Interval } from './calendar'

export type EventInput = Interval & { title: string; invitees: string[] }
export type CalendarCall =
  | { ability: 'free_busy'; resource: string; input: Interval }
  | { ability: 'create_event'; resource: string; input: EventInput }

export function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function visible(value: string): boolean {
  return typeof value === 'string' && !!value.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
}

/** Dispatch, the human decision and the next signed pass all refer to these same fields. */
export function exactCall(proposal: CalendarCall): CalendarCall {
  const { ability, resource, input } = proposal
  if (!visible(resource)) throw new Error('Invalid calendar')
  if (ability === 'free_busy') return { ability, resource, input: range(input) }
  if (proposal.ability !== 'create_event') throw new Error('Unknown ability')
  const { title, invitees } = proposal.input
  if (!visible(title) || !Array.isArray(invitees) ||
      !Array.from(invitees).every(id => visible(id) && /^[^\s@,;<>]+@[^\s@,;<>]+$/u.test(id)))
    throw new Error('Invalid event')
  return { ability: 'create_event', resource, input: { ...range(input), title, invitees: [...invitees] } }
}

export function fields(call: CalendarCall): ExactInput {
  const input = [
    { label: 'Calendar', value: call.resource },
    { label: 'Start', value: new Date(call.input.start).toISOString() },
    { label: 'End', value: new Date(call.input.end).toISOString() }
  ]
  if (call.ability === 'create_event') {
    input.push({ label: 'Title', value: call.input.title })
    for (const value of call.input.invitees) input.push({ label: 'Invite', value })
  }
  return input
}
