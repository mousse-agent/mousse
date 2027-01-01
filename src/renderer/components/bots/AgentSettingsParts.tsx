import { useEffect, useRef, type ComponentType, type ReactNode } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight } from '../../lib/icons'
import '../../styles/settings.css'
import '../../styles/bots.css'

/**
 * What Agent settings is built from, for a personal bot (`BotAboutPanel`) and a Group's bot (`GroupBotSettings`): a list
 * of lines, the pages they open in its place, and a page's rows. They hold no state of any bot.
 */

export type Icon = ComponentType<{ size?: number; strokeWidth?: number; className?: string; 'aria-hidden'?: boolean }>

/** One line of the panel's list, as Settings lists its pages: a tile in its own hue, its name, and what is in it now. */
export function NavRow({ icon: Glyph, hue, title, summary, testId, page, leaves = false, onOpen }: { icon: Icon; hue: number; title: string; summary?: ReactNode; testId?: string; page?: string; /** It opens somewhere else in the app. */ leaves?: boolean; onOpen: () => void }) {
  const Go = leaves ? ArrowUpRight : ChevronRight
  return <button type="button" className="bot-about-nav-row" data-testid={testId} data-about-page={page} {...(page || leaves ? {} : { 'aria-haspopup': 'dialog' as const })} onClick={onOpen}>
    <span className="settings-nav-item-icon" data-hue={hue}><Glyph size={13} strokeWidth={1.8} aria-hidden /></span>
    <span className="bot-about-nav-title">{title}</span>
    {summary ? <span className="bot-about-nav-summary">{summary}</span> : null}
    <Go size={14} aria-hidden className="bot-about-nav-chevron" />
  </button>
}

/** A page of the panel: Back beside its title, at most one action for the whole page, and what saves it at the bottom. */
export function AboutPage({ id, title, action, footer, onBack, children }: { id: string; title: string; action?: ReactNode; footer?: ReactNode; onBack: () => void; children: ReactNode }) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  return <section className="bot-about-page from-right" aria-labelledby={`bot-about-${id}`}>
    <header className="bot-about-page-head">
      <button ref={back} type="button" className="settings-icon-btn" aria-label="Back" title="Back" onClick={onBack}><ChevronLeft size={15} aria-hidden /></button>
      <h2 id={`bot-about-${id}`}>{title}</h2>
      {action}
    </header>
    <div className="bot-about-scroll">{children}</div>
    {footer ? <footer className="bot-about-page-foot">{footer}</footer> : null}
  </section>
}

/** A row of a page, in Settings' row anatomy: an identifying glyph, title and line, then its controls. */
export function Row({ icon: Glyph, title, desc, status, children, className, titleTip, testId }: {
  icon?: Icon
  title: ReactNode
  desc?: ReactNode
  status?: { text: string; tone: 'ok' | 'warn' | 'bad' | 'quiet' }
  children?: ReactNode
  className?: string
  titleTip?: string
  testId?: string
}) {
  return <div className={`settings-item bot-about-item${className ? ` ${className}` : ''}`} data-testid={testId}>
    {Glyph ? <div className="settings-item-lead" aria-hidden="true"><Glyph size={16} strokeWidth={1.6} /></div> : null}
    <div className="settings-item-text">
      <span className="settings-item-title" title={titleTip}>
        {title}
        {status ? <span className={`bot-about-status is-${status.tone}`}>{status.text}</span> : null}
      </span>
      {desc ? <span className="settings-item-desc">{desc}</span> : null}
    </div>
    {children ? <div className="settings-item-control">{children}</div> : null}
  </div>
}
