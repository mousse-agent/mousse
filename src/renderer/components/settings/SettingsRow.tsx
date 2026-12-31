import { useId, useState, type ReactNode } from 'react'
import { ChevronRight, type IconComponent } from '../../lib/icons'
import { onRadioGroupKeyDown, radioTabIndex } from '../../lib/radioGroupKeys'
import { COLLAPSE_DETAILS_CLASS } from '../ui/Collapse'
import { TickMark } from '../ui/Tick'

/**
 * Settings primitives. Layout rules live at the top of styles/settings.css:
 * one subtle surface per group and no other cards, no nesting, one row
 * anatomy (text left, one control right).
 */

export function SettingsPageTitle({ title, description }: { title: string; description?: ReactNode }) {
  return (
    <header className="settings-page-head">
      <h2 className="settings-page-title">{title}</h2>
      {description && <p className="settings-page-desc">{description}</p>}
    </header>
  )
}

/**
 * A section heading, then its rows (.settings-group-rows): flat on the pane in Settings
 * and inside a dialog, on one subtle group surface elsewhere. With no rows there is no surface.
 */
export function SettingsGroup({
  title,
  icon: Icon,
  description,
  action,
  titleAction,
  id,
  anchor,
  className,
  children
}: {
  title?: string
  /** Small heading glyph, only where it helps scanning a long page. Not boxed. */
  icon?: IconComponent
  description?: ReactNode
  /** Optional control aligned with the heading, e.g. a switch for the whole group. */
  action?: ReactNode
  /** A small control right after the title (a settings gear), outside the heading itself. */
  titleAction?: ReactNode
  id?: string
  /** Where a settings search result lands (lib/settingsSearch.ts). */
  anchor?: string
  className?: string
  children?: ReactNode
}) {
  const headingId = useId()
  return (
    <section
      id={id}
      className={`settings-group${className ? ` ${className}` : ''}`}
      aria-labelledby={title ? headingId : undefined}
      data-settings-anchor={anchor}
    >
      {(title || action) && (
        <div className="settings-group-head">
          <div className="settings-group-head-text">
            {title && (titleAction
              ? <div className="settings-group-title-row">
                  <h3 id={headingId} className="settings-group-title">
                    {Icon && <Icon size={15} strokeWidth={1.8} aria-hidden="true" className="settings-group-icon" />}
                    {title}
                  </h3>
                  {titleAction}
                </div>
              : <h3 id={headingId} className="settings-group-title">
                  {Icon && <Icon size={15} strokeWidth={1.8} aria-hidden="true" className="settings-group-icon" />}
                  {title}
                </h3>
            )}
            {description && <p className="settings-group-desc">{description}</p>}
          </div>
          {action && <div className="settings-group-action">{action}</div>}
        </div>
      )}
      {!title && !action && description && <p className="settings-group-desc">{description}</p>}
      <div className="settings-group-rows">{children}</div>
    </section>
  )
}

/** One setting: title and optional description on the left, one control on the right. */
export function SettingsRow({
  title,
  titleAction,
  description,
  control,
  htmlFor,
  titleId,
  disabled,
  indent,
  anchor,
  className,
  leading,
  children,
  ...rest
}: {
  /** Absent when the description alone says what the row is. */
  title?: ReactNode
  /** A glyph that identifies the item (an avatar, a device kind), left of the text. */
  leading?: ReactNode
  /** Where a settings search result lands (lib/settingsSearch.ts): Enter focuses the row's control. */
  anchor?: string
  /** Small inline action right after the title text, e.g. a reset icon button. */
  titleAction?: ReactNode
  description?: ReactNode
  control?: ReactNode
  /** Makes the title a <label> for the control with this id. */
  htmlFor?: string
  /** Id on the title, for aria-labelledby on composite controls. */
  titleId?: string
  disabled?: boolean
  /** Rows that refine the row above (e.g. a skill's default model). */
  indent?: boolean
  className?: string
  /** Full-width content under the title, for controls that do not fit on the right. */
  children?: ReactNode
  'data-task-id'?: string
  'data-device-node'?: string
}) {
  const classes = ['settings-item']
  if (disabled) classes.push('disabled')
  if (indent) classes.push('indent')
  if (children) classes.push('has-body')
  if (className) classes.push(className)
  const titleElement = title == null ? null : htmlFor ? (
    <label htmlFor={htmlFor} id={titleId} className="settings-item-title">{title}</label>
  ) : (
    <span id={titleId} className="settings-item-title">{title}</span>
  )
  return (
    <div className={classes.join(' ')} data-settings-anchor={anchor} {...rest}>
      {leading && <div className="settings-item-lead" aria-hidden="true">{leading}</div>}
      <div className="settings-item-text">
        {titleAction ? (
          <div className="settings-item-title-row">
            {titleElement}
            {titleAction}
          </div>
        ) : titleElement}
        {description && <div className="settings-item-desc">{description}</div>}
      </div>
      {control && <div className="settings-item-control">{control}</div>}
      {children && <div className="settings-item-body">{children}</div>}
    </div>
  )
}

export interface SegmentedOption<T extends string | number> {
  value: T
  label: ReactNode
  title?: string
  /** Shown greyed and skipped: a choice that is not open right now (its `title` says why). */
  disabled?: boolean
}

/**
 * Single-choice control; the selected segment is raised. One tab stop: the arrow keys move
 * between segments and choose, Home and End go to the ends.
 */
export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
  ariaLabelledBy,
  id
}: {
  value: T
  options: ReadonlyArray<SegmentedOption<T>>
  onChange: (value: T) => void
  disabled?: boolean
  ariaLabel?: string
  ariaLabelledBy?: string
  id?: string
}) {
  const anyOn = options.some((option) => option.value === value)
  return (
    <div
      id={id}
      className={anyOn ? 'settings-seg' : 'settings-seg unset'}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-disabled={disabled || undefined}
      onKeyDown={onRadioGroupKeyDown}
    >
      {options.map((option, index) => {
        const on = option.value === value
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={radioTabIndex(on, index, anyOn)}
            title={option.title}
            disabled={disabled || option.disabled}
            className={on ? 'on' : undefined}
            onClick={() => { if (!on) onChange(option.value) }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** A setting that is on or off: a small key that stays down and lights up when on (styles/tick.css). */
export function Switch({
  checked,
  onChange,
  label,
  labelledBy,
  id,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label?: string
  /** Id of visible text that names the switch, when that text is richer than a plain label. */
  labelledBy?: string
  id?: string
  disabled?: boolean
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      disabled={disabled}
      className={`toggle-switch${checked ? ' on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-cap">
        <TickMark />
      </span>
    </button>
  )
}

/** The one "Advanced" disclosure a page may have, for rarely changed settings; `label` names another (More ways). */
export function SettingsAdvanced({ label = 'Advanced', children }: { label?: string; children: ReactNode }) {
  return (
    <details className={`settings-advanced ${COLLAPSE_DETAILS_CLASS}`}>
      <summary>
        <ChevronRight size={14} aria-hidden="true" className="settings-advanced-chevron" />
        {label}
      </summary>
      <div className="settings-advanced-body">{children}</div>
    </details>
  )
}

/**
 * The exact rules behind a one-line description, folded behind a small "Details" toggle. Built from
 * phrasing elements only, so it fits inside a heading's description paragraph as well as a row's.
 * The text stays in the document while folded; the toggle reports its state to screen readers.
 */
export function MoreDetails({ label = 'Details', children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  return (
    <>
      {' '}
      <button type="button" className="settings-more-btn" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)}>
        {label}
      </button>
      <span id={bodyId} className="settings-more-body" hidden={!open}>
        {children}
      </span>
    </>
  )
}
