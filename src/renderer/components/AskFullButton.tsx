import { useState } from 'react'
import { ASK_FULL, askForFull, useAskFull } from '../lib/askAccess'

/** The way on beside a refusal of another computer's owner: ask for Full, or that it was asked. */
export function AskFullButton({ node, className }: { node: string; className: string }) {
  const full = useAskFull(node)
  const [sending, setSending] = useState(false)
  if (full !== 'ask' && full !== 'waiting') return null
  const ask = async () => {
    setSending(true)
    await askForFull(node)
    setSending(false)
  }
  return (
    <button type="button" className={className} disabled={sending || full === 'waiting'} onClick={() => void ask()}>
      {full === 'waiting' ? 'Asked · waiting' : ASK_FULL}
    </button>
  )
}
