import type { ChangelogRelease } from '../../../shared/changelog'
import { formatReleaseDate } from '../../lib/changelog'
import '../../styles/changelog.css'

/**
 * Versions newest first, each with its date and one line per change. Used by "What's new" and Settings. `limit` keeps
 * the first lines of each version (its highlights) and says how many more there are.
 */
export function ChangelogList({ releases, limit, className }: { releases: readonly ChangelogRelease[]; limit?: number; className?: string }) {
  return (
    <div className={`changelog-list${className ? ` ${className}` : ''}`}>
      {releases.map((release) => {
        const date = formatReleaseDate(release.date)
        const items = limit === undefined ? release.items : release.items.slice(0, limit)
        const more = release.items.length - items.length
        return (
          <section key={release.version} className="changelog-release" aria-label={`Mousse ${release.version}`}>
            <h4>
              <span className="changelog-version">{release.version}</span>
              {date && <span className="changelog-date">{date}</span>}
            </h4>
            <ul>
              {items.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
            {more > 0 && <p className="changelog-more">{more === 1 ? '1 more change' : `${more} more changes`}</p>}
          </section>
        )
      })}
    </div>
  )
}
