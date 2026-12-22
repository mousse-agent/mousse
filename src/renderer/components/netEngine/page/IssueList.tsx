import { useState } from 'react'
import { AlertTriangle } from '../../../lib/icons'
import type { IssueItem } from './issueItems'
import { TextButton } from './parts'

/** More rows than this show as two and a "Show more", so the list never pushes the devices off the screen. */
const SHOWN_WHOLE = 3

/** What needs this owner, above everything else. Nothing shows when nothing does. */
export function IssueList({ items, busy, onOpen }: { items: readonly IssueItem[]; busy: boolean; onOpen: (node: string) => void }) {
  const [every, setEvery] = useState(false)
  if (!items.length) return null
  const shown = every || items.length <= SHOWN_WHOLE ? items : items.slice(0, SHOWN_WHOLE - 1)
  return (
    <section className="dp-issues" aria-label="What needs you">
      <h3 className="dp-issues-head">
        <AlertTriangle size={15} aria-hidden="true" />
        {items.length === 1 ? '1 thing needs you' : `${items.length} things need you`}
      </h3>
      <div className="dp-issues-list">
        {shown.map((item) => (
          <div key={item.id} className={`dp-issue${item.order === 0 ? ' ask' : ''}`} title={item.detail} {...(item.order === 0 ? { 'data-mousse-decision': '' } : {})}>
            <p>
              {item.node ? (
                <button type="button" className="dp-issue-title" onClick={() => onOpen(item.node!)}>
                  {item.title}
                </button>
              ) : (
                <b>{item.title}</b>
              )}{' '}
              {item.text && <span className="dp-muted">{item.text}</span>}
            </p>
            {item.buttons.length > 0 && (
              <span className="dp-actions">
                {item.buttons.map((button) =>
                  button.quiet ? (
                    <TextButton key={button.label} disabled={busy} onClick={button.run}>
                      {button.label}
                    </TextButton>
                  ) : (
                    <button key={button.label} type="button" className={`settings-btn${button.primary ? ' ui-btn-primary' : ''}`} disabled={busy} onClick={button.run}>
                      {button.label}
                    </button>
                  )
                )}
              </span>
            )}
          </div>
        ))}
        {items.length > SHOWN_WHOLE && (
          <TextButton className="dp-issues-more" onClick={() => setEvery(!every)}>
            {every ? 'Show fewer' : `Show ${items.length - shown.length} more`}
          </TextButton>
        )}
      </div>
    </section>
  )
}
