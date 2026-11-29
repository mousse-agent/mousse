import { outdatedComputerName } from '../../../shared/bridge/computerErrors'
import type { ModelRouteView } from '../../../shared/harness/modelRoute'
import { errorText } from './parts'

/**
 * What a Codex entry's model provider rows show, read from the entry's own computer (`ModelRouteRows`). One state, so
 * no mix of "loading", "error" and "busy" flags can disagree:
 * - `reading`: the first read has not answered; nothing shows.
 * - `shown`: the computer's answer, with what an agreement in flight or refused is doing (`agreement`).
 * - `outdated`: that computer is too old to answer this one; the row says to update Mousse there.
 * - `unreadable`: the read failed otherwise; the row says why.
 */
export type RouteRowsState =
  | { kind: 'reading' }
  | { kind: 'shown'; view: ModelRouteView; agreement: Agreement }
  | { kind: 'outdated'; computer: string }
  | { kind: 'unreadable'; message: string }

/** An agreement asked of the computer from a shown row: none, one in flight (to the offer or back to ChatGPT), or refused. */
export type Agreement = { kind: 'none' } | { kind: 'agreeing'; to: 'offer' | 'chatgpt' } | { kind: 'refused'; message: string }

export type RouteRowsEvent =
  | { kind: 'read'; view: ModelRouteView | null }
  | { kind: 'readFailed'; error: unknown }
  | { kind: 'agree'; to: 'offer' | 'chatgpt' }
  | { kind: 'agreed'; view: ModelRouteView }
  | { kind: 'agreeFailed'; error: unknown }

/** No route and no offer read as a ChatGPT view: the rows show nothing for it. */
const CHATGPT: ModelRouteView = { kind: 'chatgpt' }

export function routeRowsTransition(state: RouteRowsState, event: RouteRowsEvent): RouteRowsState {
  switch (event.kind) {
    case 'read':
      // A read again (the entry was checked) replaces the view and keeps an agreement in flight.
      return { kind: 'shown', view: event.view ?? CHATGPT, agreement: state.kind === 'shown' && state.agreement.kind === 'agreeing' ? state.agreement : { kind: 'none' } }
    case 'readFailed': {
      const computer = outdatedComputerName(event.error)
      return computer ? { kind: 'outdated', computer } : { kind: 'unreadable', message: errorText(event.error) }
    }
    case 'agree':
      // Only a shown row offers a choice, and one at a time.
      if (state.kind !== 'shown' || state.agreement.kind === 'agreeing') return state
      return { ...state, agreement: { kind: 'agreeing', to: event.to } }
    case 'agreed':
      // The computer's answer to the agreement is what it now runs on.
      return { kind: 'shown', view: event.view, agreement: { kind: 'none' } }
    case 'agreeFailed':
      if (state.kind !== 'shown') return state
      return { ...state, agreement: { kind: 'refused', message: errorText(event.error) } }
  }
}
