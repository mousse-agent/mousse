import { useEffect, useState } from 'react'
import { releasesSince, type ChangelogRelease, type WhatsNewState } from '../../../shared/changelog'
import { BUNDLED_CHANGELOG, openFullChangelog, WHATS_NEW_HIGHLIGHTS } from '../../lib/changelog'
import { Modal } from '../ui/Modal'
import { ChangelogList } from './ChangelogList'

/**
 * Once, on the first launch after an update: what changed in every version since the one last used here, up to 8
 * highlights per version, and "See all changes" for the full list in Settings. Closing it
 * (Escape, the close button or a click outside) remembers this version, so it never shows again for it. With nothing
 * to list it is remembered at once, without showing.
 */
export function WhatsNewModal({ changelog = BUNDLED_CHANGELOG }: { changelog?: readonly ChangelogRelease[] }) {
  const [shown, setShown] = useState<{ state: WhatsNewState; releases: ChangelogRelease[] } | null>(null)
  useEffect(() => {
    let live = true
    window.mousse?.whatsNew?.get()
      .then((state) => {
        if (!live || !state) return
        const releases = releasesSince(changelog, state.since, state.current)
        if (releases.length) setShown({ state, releases })
        else void window.mousse?.whatsNew?.dismiss().catch(() => undefined)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [changelog])
  if (!shown) return null
  const close = () => {
    setShown(null)
    void window.mousse?.whatsNew?.dismiss().catch(() => undefined)
  }
  return (
    <Modal open title="What's new in Mousse" onClose={close} className="whats-new">
      <p className="whats-new-since">Changes since {shown.state.since}</p>
      <ChangelogList releases={shown.releases} limit={WHATS_NEW_HIGHLIGHTS} />
      <button type="button" className="whats-new-all" onClick={() => { close(); openFullChangelog() }}>See all changes</button>
    </Modal>
  )
}
