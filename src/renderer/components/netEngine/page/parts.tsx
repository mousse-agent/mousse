import type { ReactNode } from 'react'
import type { Tone } from './pairState'

/** An icon that does or opens one thing, named by its tooltip. `open` makes it one that opens and closes a panel. */
export function IconButton({
  label,
  onClick,
  open,
  danger,
  disabled,
  children
}: {
  label: string
  onClick: () => void
  open?: boolean
  danger?: boolean
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={`settings-icon-btn dp-icon${open ? ' on' : ''}${danger ? ' danger' : ''}`}
      title={label}
      aria-label={label}
      {...(open === undefined ? {} : { 'aria-expanded': open })}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** A quiet button that reads as text. */
export function TextButton({
  onClick,
  title,
  disabled,
  className,
  children
}: {
  onClick: () => void
  title?: string
  disabled?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <button type="button" className={`dp-text${className ? ` ${className}` : ''}`} title={title} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  )
}

export const Dot = ({ tone, title, waiting }: { tone: Tone; title?: string; waiting?: boolean }) => (
  <span className={`dp-dot ${tone}${waiting ? ' waiting' : ''}`} title={title} aria-hidden={title ? undefined : 'true'} {...(title ? { role: 'img', 'aria-label': title } : {})} />
)

/** A card's top: what it is, its name, what it runs, and its few icons. */
export function CardHead({
  icon,
  name,
  mark,
  sub,
  children
}: {
  icon: ReactNode
  name: string
  mark?: ReactNode
  sub?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="dp-head">
      <span className="dp-head-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="dp-head-text">
        <span className="dp-name">
          <b title={name}>{name}</b>
          {mark}
        </span>
        {sub && <small>{sub}</small>}
      </span>
      {children && <span className="dp-icons">{children}</span>}
    </div>
  )
}

/** One line of a card: what it is on the left, its value or control on the right. */
export const Line = ({ label, title, big, children }: { label: ReactNode; title?: string; big?: boolean; children?: ReactNode }) => (
  <div className={`dp-line${big ? ' big' : ''}`} title={title}>
    <span>{label}</span>
    {children}
  </div>
)

/** One setting of a panel under the cards: its name, a short line about it, and its control. */
export const PanelRow = ({ title, text, children }: { title: ReactNode; text?: ReactNode; children?: ReactNode }) => (
  <div className="dp-panel-row">
    <span className="dp-panel-text">
      <b>{title}</b>
      {text && <small>{text}</small>}
    </span>
    {children}
  </div>
)
