/**
 * Mousse localstaging's first-launch import from the normal Mousse profile (`src/mms/profiles/mousseImport`): asked
 * once, on a localstaging profile with no answer recorded. `mousseImport.status` says whether to ask; `mousseImport.answer`
 * records the answer and, for `bring`, imports.
 */

/** `ask`: show the question. `answered`: asked before. `none`: nothing to import from (or not localstaging). */
export type MousseImportState = 'ask' | 'answered' | 'none'

export type MousseImportAnswer = 'bring' | 'empty'

export interface MousseImportStatus {
  state: MousseImportState
  /** The answer recorded, when `answered`. */
  answer?: MousseImportAnswer
}

export interface MousseImportResult {
  /** The allow-listed settings and look were saved. */
  settings: boolean
  providers: { brought: string[]; notBrought: Array<{ instanceId: string; reason: string }> }
  projects: { brought: number; missing: number }
  skills: { brought: string[]; alreadyHere: string[] }
  wallpapers: number
  extensions: { brought: string[]; notBrought: Array<{ extensionId: string; reason: string }> }
  /**
   * API keys: `not_brought` when this build does not read them (providers show Add key), `brought` when they were,
   * `skipped` with `reason` when the normal app's vault could not be read without changing it.
   */
  keys: { brought: number; state: 'not_brought' | 'brought' | 'skipped'; reason?: string }
}

export interface MousseImportAnswerResponse {
  status: MousseImportStatus
  /** What was brought, for `bring`. */
  result?: MousseImportResult
}

/** What came across, as a list: "settings and look, 2 providers, 1 project". Empty when nothing did. */
export function mousseImportBrought(result: MousseImportResult): string {
  const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
  const parts: string[] = []
  if (result.settings) parts.push('settings and look')
  if (result.providers.brought.length) parts.push(count(result.providers.brought.length, 'provider'))
  if (result.projects.brought) parts.push(count(result.projects.brought, 'project'))
  if (result.skills.brought.length) parts.push(count(result.skills.brought.length, 'skill'))
  if (result.extensions.brought.length) parts.push(count(result.extensions.brought.length, 'extension'))
  if (result.keys.brought) parts.push(count(result.keys.brought, 'API key'))
  return parts.join(', ')
}

/** One line for the command line: what came across, and what is still to do. */
export function mousseImportSummary(result: MousseImportResult): string {
  const brought = mousseImportBrought(result)
  const done = brought ? `Brought ${brought}.` : 'Nothing to bring.'
  if (result.keys.state === 'brought') return `${done} Sign in again where a provider asks.`
  const why = result.keys.state === 'skipped' && result.keys.reason ? ` API keys stayed in Mousse: ${result.keys.reason}` : ''
  return `${done}${why} Sign in or add keys where a provider asks.`
}
