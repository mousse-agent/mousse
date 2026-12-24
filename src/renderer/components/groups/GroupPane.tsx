import type { ReactNode } from 'react'
import { ArrowLeft, type IconComponent } from '../../lib/icons'

/** One line of what to know before going on, beside the form. */
export function GroupFact({ icon: Icon, children }: { icon: IconComponent; children: ReactNode }) {
  return (
    <p className="group-fact">
      <Icon size={14} aria-hidden="true" />
      <span>{children}</span>
    </p>
  )
}

/**
 * One step of creating or joining a Group: what to know on the left and the form on the right, one above the other in
 * a narrow window. A step with no form (`about` absent) uses the whole width. The buttons stay in view while the rest
 * scrolls.
 */
export function GroupPane({
  title,
  onBack,
  about,
  children,
  footer
}: {
  /** Names a step after the first one; the dialog already names the first. */
  title?: string
  onBack?: () => void
  about?: ReactNode
  children: ReactNode
  footer: ReactNode
}) {
  const heading = title && (
    <div className="group-pane-heading">
      {onBack && (
        <button className="settings-icon-btn" title="Back" aria-label="Back" onClick={onBack}>
          <ArrowLeft size={16} />
        </button>
      )}
      <h4>{title}</h4>
    </div>
  )
  return (
    <div className={`group-pane${about ? ' is-split' : ''}`}>
      <div className="modal-body">
        {about && (
          <div className="group-about">
            {heading}
            {about}
          </div>
        )}
        <div className="group-form">
          {!about && heading}
          {children}
        </div>
      </div>
      <footer className="modal-footer">{footer}</footer>
    </div>
  )
}
