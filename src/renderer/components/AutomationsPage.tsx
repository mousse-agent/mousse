import { useEffect, useRef } from 'react'
import { useAppStore } from '../stores/appStore'
import { AutomationsInbox } from './automations/inbox/AutomationsInbox'
import { EMPTY_INBOX, useInboxStore } from './automations/inbox/inboxStore'
// Edit details uses Settings' buttons and fields (.settings-btn): their CSS loads with the page, not only once the
// Settings chunk has.
import '../styles/settings.css'
import '../styles/automations-page.css'

/** The Automations rail page: every automation, and the run of one of them. */
export function AutomationsPage() {
  const open = useAppStore((s) => s.scheduledOpen)
  const profileId = useAppStore((s) => s.profileId)
  const pageRef = useRef<HTMLDivElement>(null)
  // The page takes focus when it opens, so its page-scoped keys work at once; a click inside keeps it there.
  useEffect(() => {
    if (open && !pageRef.current?.contains(document.activeElement)) pageRef.current?.focus({ preventScroll: true })
  }, [open])
  // Another profile: another mailbox.
  const shownFor = useRef(profileId)
  useEffect(() => {
    if (shownFor.current === profileId) return
    shownFor.current = profileId
    useInboxStore.setState(EMPTY_INBOX)
  }, [profileId])
  return (
    <div ref={pageRef} className="automations-page" hidden={!open} tabIndex={-1} data-mousse-guarded={open ? '' : undefined} data-automations-workspace="" data-view="inbox">
      <div className="automations-page-body">
        <AutomationsInbox key={profileId} active={open} />
      </div>
    </div>
  )
}
