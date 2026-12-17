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

export const MOUSSE_IMPORT_METHODS = ['mousseImport.status', 'mousseImport.answer'] as const

/** One short line of what came across, for a toast or the CLI. */
export function mousseImportSummary(result: MousseImportResult): string {
  const parts: string[] = []
  if (result.settings) parts.push('settings and look')
  if (result.providers.brought.length) parts.push(`${result.providers.brought.length} provider${result.providers.brought.length === 1 ? '' : 's'}`)
  if (result.projects.brought) parts.push(`${result.projects.brought} project${result.projects.brought === 1 ? '' : 's'}`)
  if (result.skills.brought.length) parts.push(`${result.skills.brought.length} skill${result.skills.brought.length === 1 ? '' : 's'}`)
  if (result.extensions.brought.length) parts.push(`${result.extensions.brought.length} extension${result.extensions.brought.length === 1 ? '' : 's'}`)
  if (result.keys.brought) parts.push(`${result.keys.brought} API key${result.keys.brought === 1 ? '' : 's'}`)
  const brought = parts.length ? `Brought ${parts.join(', ')}.` : 'Nothing to bring.'
  return result.keys.state === 'brought' ? `${brought} Sign in again where a provider asks.` : `${brought} Sign in or add keys where a provider asks.`
}
