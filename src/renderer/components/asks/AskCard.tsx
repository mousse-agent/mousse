import { useState, type ReactNode } from 'react'
import { CircleCheck, Shield } from '../../lib/icons'
import type { BotAskCard as BotAskData } from '../../../shared/bots/personal/chat'
import { RowMenu, type RowMenuItem } from '../integrations/RowMenu'

/**
 * The one Needs you ask: something asks for a right, and the person answers Allow or Not now. Every ask renders
 * through it: a bot's ask (in its chat and in Needs you), a thread's permission request and a workflow step's approval.
 * `card` is the ask in a conversation (the line, its note, Not now and Allow); `row`
 * is its Needs you row (the line, Allow as the one action, Not now in "…"). Once answered it is one line.
 */
export interface AskCardProps {
  /** "Pip wants to **read files in ~/Notes**": who asks and what it wants. */
  line: ReactNode
  /** The line as plain text, for the row's tooltip and labels. */
  lineText: string
  note?: string
  /** What Allow gives in full, as the note's tooltip (a bot's "use your threads"). */
  tip?: string
  /** What Allow grants, by name, on one line the person can open (an MCP server's tools), and what else it can't grant. */
  details?: { summary: string; items: string[]; more?: string }
  /** Allow is off, with this as its tooltip (an MCP server whose tools are still loading); Not now still works. */
  allowOff?: string
  /** An answered ask shows `answered` as its one line. */
  answered?: { text: string; allowed: boolean }
  layout?: 'card' | 'row'
  /** One destructive command's ask: Allow once (this command, now) is the main action, and Allow gives Full commands. */
  once?: boolean
  onAnswer(answer: AskAnswer): Promise<void> | void
  /** The row: its automation's name, key and what else "…" offers (Open thread). */
  row?: { name: string; key: string; kind: string; menu?: RowMenuItem[]; onOpen?: () => void }
  /** The card's group label ("Pip asks"). */
  label?: string
}

/** Allow, Not now, or Allow once (a command's ask only). */
export type AskAnswer = 'allow' | 'allow_once' | 'not_now'

export function AskCard({ line, lineText, note, tip, details, allowOff, answered, layout = 'card', once = false, onAnswer, row, label }: AskCardProps) {
  const [busy, setBusy] = useState(false)
  const answer = async (choice: AskAnswer) => {
    setBusy(true)
    try { await onAnswer(choice) } finally { setBusy(false) }
  }
  if (answered) {
    return <div className="ask-card-answer" role="status">{answered.allowed && <CircleCheck size={13} aria-hidden />}{answered.text}</div>
  }
  if (layout === 'row' && row) {
    return <div className="automation-row" data-testid="automation-row" data-key={row.key} data-kind={row.kind} data-ask="" data-mousse-decision="" role="option" aria-selected={false}>
      <span className="automation-glyph needs" data-glyph="needs" title="Needs you" role="img" aria-label="Needs you">⚠</span>
      <button type="button" className="automation-row-main" data-row-button="" title={tip ?? (note || undefined)} onClick={row.onOpen}>
        <span className="automation-row-name">{row.name}</span>
        <span className="automation-row-meta"><span className="automation-row-seg tone-warn" data-meta="attention">{line}</span></span>
      </button>
      <button type="button" className="settings-btn automation-primary primary" data-primary="allow" data-testid="automation-ask-allow" title={allowOff ?? lineText} disabled={busy || allowOff !== undefined} onClick={() => void answer(once ? 'allow_once' : 'allow')} aria-label={`: ${row.name}`}>{once ? 'Allow once' : 'Allow'}</button>
      <RowMenu label={`More actions for ${row.name}`} items={[...(once ? [{ label: 'Allow Full commands', testId: 'automation-ask-allow-full', onSelect: () => void answer('allow') }] : []), { label: 'Not now', testId: 'automation-ask-not-now', onSelect: () => void answer('not_now') }, ...(row.menu ?? [])]} />
    </div>
  }
  return <div className="ask-card" role="group" aria-label={label ?? lineText}>
    <div className="ask-card-title"><Shield size={16} aria-hidden /><span>{line}</span></div>
    {note && <p className="ask-card-note" title={tip}>{note}</p>}
    {details && details.items.length > 0 && <details className="ask-card-details">
      <summary>{details.summary}</summary>
      <p>{details.items.join(', ')}</p>
      {details.more && <p>{details.more}</p>}
    </details>}
    <div className="ask-card-actions" data-mousse-decision="">
      <button type="button" className="bot-ghost-button" disabled={busy} onClick={() => void answer('not_now')}>Not now</button>
      {once && <button type="button" className="bot-ghost-button" disabled={busy || allowOff !== undefined} title="Run any command without asking" onClick={() => void answer('allow')}>Allow Full commands</button>}
      <button type="button" className="chat-primary-button" disabled={busy || allowOff !== undefined} title={allowOff} onClick={() => void answer(once ? 'allow_once' : 'allow')}>{once ? 'Allow once' : 'Allow'}</button>
    </div>
  </div>
}

/**
 * The one line a bot's answered ask becomes. A run's Allow says what happens now: the work carries on with it, the bot
 * has it from its next run, or nothing of the bot is running and it has it from now on.
 */
export function askAnswerLine(ask: BotAskData, fromRun = false): string {
  if (ask.status === 'allowed') {
    if (ask.allowedOnce) return `Allowed once: ${ask.title}`
    if (ask.kind === 'export_memory') return 'Saved its memory to the folder you picked'
    if (ask.carriesOn) return (ask.carried ?? 0) > 1 ? `Allowed: ${ask.title}. ${ask.carried} pieces of work carry on now.` : `Allowed: ${ask.title}. It carries on with this now.`
    if (!fromRun) return `Allowed: ${ask.title}`
    return ask.idle ? `Allowed: ${ask.title}. Nothing is running now; it has this from now on.` : `Allowed: ${ask.title}. It uses it from the next run.`
  }
  if (ask.status === 'not_now') return `Not now: ${ask.title}`
  return `No longer needed: ${ask.title}`
}

/** A bot's ask in its chat: "<name> wants to <title>"; an `export_memory` ask's Allow picks a folder first. */
export function BotAsk({ botName, ask, fromRun = false, onAnswer, onExport }: {
  botName: string
  ask: BotAskData
  /** A run's ask (a notice row): its answered line says what Allow did for the run (`askAnswerLine`). */
  fromRun?: boolean
  onAnswer(answer: AskAnswer): Promise<void> | void
  /** `export_memory`: Allow picks a folder and saves the memory there, then closes the card. */
  onExport?(): Promise<void> | void
}) {
  return <AskCard
    line={<>{botName} wants to <strong>{ask.title}</strong></>}
    lineText={`${botName} wants to ${ask.title}`}
    label={`${botName} asks`}
    {...(ask.note ? { note: ask.note } : {})}
    {...(ask.tip ? { tip: ask.tip } : {})}
    {...(ask.details ? { details: ask.details } : {})}
    {...(ask.loading ? { allowOff: 'Its tools are still loading' } : {})}
    {...(ask.once ? { once: true } : {})}
    {...(ask.status !== 'open' ? { answered: { text: askAnswerLine(ask, fromRun), allowed: ask.status === 'allowed' } } : {})}
    onAnswer={(answer) => (answer === 'allow' && ask.kind === 'export_memory' && onExport ? onExport() : onAnswer(answer))}
  />
}
