import { useEffect, useState } from 'react'
import { maskEmail } from '../../../shared/maskEmail'
import { Eye, EyeOff } from '../../lib/icons'

/**
 * The Mousse ID account email, masked (`al•••@g•••.com`) and blurred until the eye is clicked. While masked, only the
 * masked text is on the page: never the real address, not in a title or a label either. It masks again when the
 * window loses focus or is hidden, and on unmount (leaving the view, closing the menu or changing Settings section).
 */
export function MaskedEmail({ email, className }: { email: string; className?: string }) {
  const [revealed, setRevealed] = useState(false)

  useEffect(() => setRevealed(false), [email])
  useEffect(() => {
    if (!revealed) return
    const hide = () => setRevealed(false)
    const hidden = () => { if (document.visibilityState === 'hidden') hide() }
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [revealed])

  const Icon = revealed ? EyeOff : Eye
  return (
    <span className={`masked-email${revealed ? ' is-revealed' : ''}${className ? ` ${className}` : ''}`} data-masked-email="">
      <span className="masked-email-text">{revealed ? email : maskEmail(email)}</span>
      <button
        type="button"
        className="masked-email-eye"
        aria-label={revealed ? 'Hide email' : 'Show email'}
        aria-pressed={revealed}
        title={revealed ? 'Hide email' : 'Show email'}
        onClick={(event) => {
          // Inside a menu row or a card, the eye only shows the email.
          event.stopPropagation()
          setRevealed((value) => !value)
        }}
      >
        <Icon size={13} aria-hidden="true" />
      </button>
    </span>
  )
}
