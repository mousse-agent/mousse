import type { BrowserAction } from '../../shared/browser/types'
import { fail } from '../errors'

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

/** Text as a rich editor shows it: white space (line breaks and no-break spaces too) as single spaces, zero-width marks left out. */
function editorText(text: string): string {
  return text.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim()
}

/** The most of a field's text, and of the text asked for, a fill's message repeats. */
const SHOWN_CHARS = 200

const quoted = (text: string) => JSON.stringify(text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text)

/**
 * What a fill's read-back says: `matched` when the field shows the text asked for (a rich editor's text as it reads,
 * its paragraphs and spacing aside). Otherwise it says what the field shows and what was asked, as facts, and the fill
 * is not failed: a page may rewrite what goes in (a phone number's format, a length limit). A field left empty fails.
 * A password field is never read (`secret`): nothing of it is said. Nothing is ever typed again: the text may already
 * be in.
 */
export function fillReadBack(asked: string, shown: { value: string; editor: boolean; secret?: boolean }): { matched: boolean; message?: string } {
  if (shown.secret) return { matched: false }
  const value = shown.editor ? editorText(shown.value) : shown.value
  if (value === (shown.editor ? editorText(asked) : asked)) return { matched: true }
  if (asked && !value.trim()) fail('not_actionable', 'Fill did not stick: the field is empty. Read the page again to see why before trying another way.')
  return { matched: false, message: `The field shows ${quoted(value)}; asked ${asked ? quoted(asked) : 'for it to be empty'}.` }
}
