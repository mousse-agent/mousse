import type { ChangelogRelease } from '../../../shared/changelog'
import { formatReleaseDate } from '../../lib/changelog'
import '../../styles/changelog.css'

/** Versions newest first, each with its date and one line per change. Used by "What's new" and Settings. */
export function ChangelogList({ releases, className }: { releases: readonly ChangelogRelease[]; className?: string }) {
  return (
    <div className={`changelog-list${className ? ` ${className}` : ''}`}>
      {releases.map((release) => {
        const date = formatReleaseDate(release.date)
        return (
          <section key={release.version} className="changelog-release" aria-label={`Mousse ${release.version}`}>
            <h4>
              <span className="changelog-version">{release.version}</span>
              {date && <span className="changelog-date">{date}</span>}
            </h4>
            <ul>
              {release.items.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
          </section>
        )
      })}
    </div>
  )
}
