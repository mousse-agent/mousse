import { useEffect, useRef, type ReactNode } from 'react'
import { ChevronLeft } from '../../../lib/icons'
import type { BotLook } from '../../../../shared/bots/personal/look'
import { BotFace } from '../../bots/face/BotFace'
import { hasOpenDialog } from '../../ui/Modal'
import type { Tone } from './pairState'

/** An icon that does or opens one thing, named by its tooltip. `open` makes it one that opens and closes a panel. */
export function IconButton({
  label,
  onClick,
  open,
  danger,
  disabled,
  opens,
  move,
  children
}: {
  label: string
  onClick: () => void
  open?: boolean
  /** It opens a `Popup`: a press on it is left to the button, so the popup can go on to another one. */
  opens?: boolean
  /** Its name for the page's motion (`moves.ts`). */
  move?: string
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
      data-popup={opens ? '' : undefined}
      data-move={move}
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

/** Text that changes in place: the old words fade out while the new ones fade in. */
export const Fade = ({ text, title }: { text: string; title?: string }) => (
  <span key={text} className="dp-tx" title={title}>
    {text}
  </span>
)

/** One side of the page, this computer's or the device's: its surface lies behind its content, so it can change shape. */
export function Side({
  id,
  label,
  shape,
  node,
  children
}: {
  id: 'here' | 'there'
  label: string
  /** A phone's or a tablet's own outline; without one it is a card. */
  shape?: 'phone' | 'tablet'
  node?: string
  children: ReactNode
}) {
  return (
    <section className={`dp-side ${id}${shape ? ` device ${shape}` : ''}`} aria-label={label} data-device-node={node}>
      <span className="dp-surface" data-move={`side-${id}`} data-move-as="size" aria-hidden="true">
        <i className="dp-camera" />
        <i className="dp-home" />
        <i className="dp-key" />
        <i className="dp-key low" />
      </span>
      {children}
    </section>
  )
}

/** The name at the top of a side, or in the middle of a phone. */
export const SideName = ({ id, name, mark, sub }: { id: string; name: string; mark?: ReactNode; sub?: ReactNode }) => (
  <div className="dp-who">
    <b title={name} data-move={`${id}-name`}>
      <Fade text={name} />
    </b>
    {mark && (
      <span className="dp-who-mark" data-move={`${id}-mark`} data-move-as="scale">
        {mark}
      </span>
    )}
    {sub && <small data-move={`${id}-sub`}>{sub}</small>}
  </div>
)

/** The top of a page inside this computer's card, with the way back. */
export const PageHead = ({ title, sub, onBack, children }: { title: string; sub?: string; onBack: () => void; children?: ReactNode }) => (
  <div className="dp-page-head">
    <IconButton label="Back" onClick={onBack}>
      <ChevronLeft size={15} />
    </IconButton>
    <span className="dp-head-text">
      <b>{title}</b>
      {sub && <small title={sub}>{sub}</small>}
    </span>
    {children}
  </div>
)

/** A bot's face that keeps its place in the page's motion: the small one in a row is the same as the one in the picker. */
export const Face = ({ id, look, size }: { id: string; look: BotLook; size: number }) => (
  <span className="dp-face" data-move={`face-${id}`} data-move-as="scale" style={{ width: size, height: size }}>
    <span data-still="">
      <BotFace look={look} state="idle" size={size} view="head" still />
    </span>
  </span>
)

/** A few faces close together, and how many more there are. */
export const Faces = ({ of, bots, shown = 4 }: { of: string; bots: ReadonlyArray<{ id: string; look: BotLook }>; shown?: number }) => (
  <span className="dp-faces">
    {bots.slice(0, shown).map((bot) => (
      <Face key={bot.id} id={`${of}-${bot.id}`} look={bot.look} size={20} />
    ))}
    {bots.length > shown && <small>+{bots.length - shown}</small>}
  </span>
)

/**
 * The one popup of the page, under the button that opens it. A press outside it closes it, and so does Escape, which
 * gives the focus back to that button. Only one is open at a time, and from one button to the next it travels.
 */
export function Popup({ label, end, form, onClose, children }: { label: string; /** It lines up with its button's right side. */ end?: boolean; /** What it holds reads from the left. */ form?: boolean; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const press = (event: PointerEvent) => {
      const target = event.target as Element
      if (!box.current?.contains(target) && !target.closest?.('[data-popup]') && !hasOpenDialog()) close.current()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || hasOpenDialog()) return
      event.preventDefault()
      event.stopPropagation()
      box.current?.parentElement?.querySelector<HTMLElement>('[data-popup][aria-expanded="true"]')?.focus()
      close.current()
    }
    document.addEventListener('pointerdown', press)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', press)
      document.removeEventListener('keydown', key, true)
    }
  }, [])
  useEffect(() => box.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }), [])
  return (
    <div ref={box} className={`dp-pop${end ? ' end' : ''}${form || end ? ' form' : ''}`} role="dialog" aria-label={label} data-move="pop" data-move-as="pop">
      <div className="dp-pop-in">{children}</div>
    </div>
  )
}

/** Runs `run` for a real press, not for the second half of a double click that opened what it stands in. */
export const deliberate = (run: () => void) => (event: { detail: number }) => {
  if (event.detail <= 1) run()
}
