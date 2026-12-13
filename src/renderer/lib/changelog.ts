import type { ChangelogRelease } from '../../shared/changelog'
import { openSettingsSection } from './settingsNavigation'

/** Set at build time from CHANGELOG.md (electron.vite.config.ts, scripts/changelog.mjs). */
declare const __MOUSSE_CHANGELOG__: ChangelogRelease[] | undefined

/** Every version's changes this build knows, newest first; empty where the build bundled none (tests). */
export const BUNDLED_CHANGELOG: readonly ChangelogRelease[] = typeof __MOUSSE_CHANGELOG__ !== 'undefined' && Array.isArray(__MOUSSE_CHANGELOG__) ? __MOUSSE_CHANGELOG__ : []

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `2026-12-13` as `13 Dec 2026`; the calendar day as written, with no time zone shift. */
export function formatReleaseDate(date: string | undefined): string | undefined {
  const match = date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null
  if (!match) return undefined
  const month = MONTHS[Number(match[2]) - 1]
  return month ? `${Number(match[3])} ${month} ${match[1]}` : undefined
}

/** How many lines of each version "What's new" shows; the rest are in Settings. */
export const WHATS_NEW_HIGHLIGHTS = 8

const CHANGELOG_OPEN_EVENT = 'mousse:changelog-open'
let changelogOpenRequested = false

/** Opens Settings, General, at the changelog with the full list shown. */
export function openFullChangelog(): void {
  changelogOpenRequested = true
  window.dispatchEvent(new Event(CHANGELOG_OPEN_EVENT))
  openSettingsSection('general', 'general-changelog')
}

/** Whether the full changelog was asked for since this was last called; for a Settings page that mounts after. */
export function takeChangelogOpenRequest(): boolean {
  const requested = changelogOpenRequested
  changelogOpenRequested = false
  return requested
}

/** Calls `open` whenever the full changelog is asked for while Settings is mounted. */
export function onChangelogOpenRequest(open: () => void): () => void {
  const handler = () => {
    changelogOpenRequested = false
    open()
  }
  window.addEventListener(CHANGELOG_OPEN_EVENT, handler)
  return () => window.removeEventListener(CHANGELOG_OPEN_EVENT, handler)
}
