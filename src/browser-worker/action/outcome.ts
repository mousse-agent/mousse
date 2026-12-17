import type { BrowserAction } from '../../shared/browser/types'

/** What an action that ran without error was told of its effect: checked, or not. */
export interface ActionChecks {
  /** A fill's value was read back and matched. */
  readBack?: boolean
  /** A check read the box in the state asked for. */
  stateRead?: boolean
  /** A navigation's page loaded. */
  loaded?: boolean
  /** The state asked for (`expected`) was seen. */
  expected?: boolean
}

/** The message of an action whose effect nothing checked. */
export const UNCHECKED_ACTION_MESSAGE = 'Not checked: the action ran, and nothing confirmed its effect.'

/**
 * `verified` only when something confirmed the action's effect: a check read its box's state, a fill
 * its value, a navigation its page, `expected` the state asked for. Anything else ran and is
 * `unverified`, never a false `verified` (a box with no state to read included).
 */
export function actionOutcome(action: BrowserAction, checks: ActionChecks): 'verified' | 'unverified' {
  if (checks.expected) return 'verified'
  if (action.type === 'check' && checks.stateRead) return 'verified'
  if (action.type === 'fill' && checks.readBack) return 'verified'
  if ((action.type === 'navigate' || action.type === 'back' || action.type === 'forward' || action.type === 'reload') && checks.loaded) return 'verified'
  return 'unverified'
}
