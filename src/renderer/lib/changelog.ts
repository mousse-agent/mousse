import type { ChangelogRelease } from '../../shared/changelog'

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
