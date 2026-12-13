import { compareVersions } from './net/version'

/** One version's changes, as the build bundles them from CHANGELOG.md (scripts/changelog.mjs). */
export interface ChangelogRelease {
  version: string
  /** The day it was released, `yyyy-mm-dd`. */
  date?: string
  /** One short line per change. */
  items: string[]
}

/** What "What's new" knows at startup: the version whose changes were last seen, when there is something newer. */
export interface WhatsNewState {
  since: string
  current: string
}

export const WHATS_NEW_IPC = {
  get: 'whatsNew:get',
  dismiss: 'whatsNew:dismiss'
} as const

/** The releases after `since`, up to and including `current`, newest first. */
export function releasesSince(changelog: readonly ChangelogRelease[], since: string, current: string): ChangelogRelease[] {
  return changelog.filter((release) => compareVersions(release.version, since) === 1 && (compareVersions(release.version, current) ?? 1) <= 0)
}

/**
 * Whether this launch shows "What's new", and what to remember. `seen` is the version whose changes were last
 * shown (or the first version run here); `installedFrom` is the version an in-app update replaced, kept from before
 * this feature existed. A first run remembers the version and shows nothing, as does a downgrade or the same version.
 */
export function decideWhatsNew(input: { seen?: string; installedFrom?: string; current: string }): { show?: WhatsNewState; remember?: string } {
  const { current } = input
  if (compareVersions(current, current) === undefined || /^0\.0\.0(?:$|[-+])/.test(current)) return {}
  const seen = input.seen && compareVersions(input.seen, input.seen) !== undefined ? input.seen : undefined
  if (seen) return compareVersions(current, seen) === 1 ? { show: { since: seen, current } } : {}
  // No record yet: an update from a version without this feature still shows what it brought.
  if (input.installedFrom && compareVersions(current, input.installedFrom) === 1) {
    return { show: { since: input.installedFrom, current }, remember: input.installedFrom }
  }
  return { remember: current }
}
