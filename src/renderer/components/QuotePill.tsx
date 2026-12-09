import { Fragment, type ReactNode } from 'react'
import { Reply } from '../lib/icons'
import { splitSentMessage } from '../lib/composerQuotes'

/**
 * A quote a sent message replied to (#364): the reply icon and the quoted words, at its place in the message. With
 * `onShow` it is a button that shows the message the words came from (#2041).
 */
export function SentQuotePill({ text, onShow }: { text: string; onShow?: (text: string) => void }) {
  const content = (
    <>
      <Reply size={13} strokeWidth={2} className="sent-quote-icon" aria-hidden />
      <span className="sr-only">Replying to: </span>
      <span className="sent-quote-text">{text}</span>
    </>
  )
  if (!onShow) return <span className="sent-quote-pill" title={text}>{content}</span>
  return (
    <button type="button" className="sent-quote-pill" title={text} onClick={() => onShow(text)}>
      {content}
    </button>
  )
}

/**
 * A sent message's words with each quote it replied to drawn as a pill. The words themselves are what the agent got:
 * every quote in double quotes, in a paragraph of its own (`lib/composerQuotes.ts`). `onShowQuote` makes each pill show
 * the message its words came from.
 */
export function WithSentQuotes({ text, render, onShowQuote }: { text: string; render: (text: string) => ReactNode; onShowQuote?: (text: string) => void }) {
  const segments = splitSentMessage(text)
  if (segments.length === 1 && segments[0]!.kind === 'text') return <>{render(text)}</>
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={index}>{segment.kind === 'quote' ? <SentQuotePill text={segment.text} onShow={onShowQuote} /> : render(segment.text)}</Fragment>
      ))}
    </>
  )
}
