import { Reply, X } from '../lib/icons'

export interface ComposerReplyBarProps {
  /** The opening of the message replied to. */
  text: string
  /** × (and Escape in the text box) cancels the reply. */
  onCancel: () => void
  /** Shows the message replied to; without it the quote is not a button. */
  onShow?: () => void
}

/**
 * The message the next one replies to, above the composer's text box (#1049): the reply icon and the message's opening
 * on one line, and × to cancel. A click on the quote shows the message.
 */
export function ComposerReplyBar({ text, onCancel, onShow }: ComposerReplyBarProps) {
  const quote = (
    <>
      <Reply size={13} strokeWidth={2} className="composer-reply-icon" aria-hidden />
      <span className="sr-only">Replying to: </span>
      <span className="composer-reply-text">{text}</span>
    </>
  )
  return (
    <div className="composer-reply" data-find-ignore>
      <div className="composer-reply-bar">
        {onShow ? (
          <button type="button" className="composer-reply-quote" title="Show message" onClick={onShow}>
            {quote}
          </button>
        ) : (
          <span className="composer-reply-quote" title={text}>
            {quote}
          </span>
        )}
        <button type="button" className="composer-reply-cancel" aria-label="Cancel reply" title="Cancel reply" onClick={onCancel}>
          <X size={14} strokeWidth={2} aria-hidden />
        </button>
      </div>
    </div>
  )
}
