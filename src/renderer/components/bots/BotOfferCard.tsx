import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { BOT_OFFER_REFUSALS, isBotOfferRefusal, offerShownState, plainOfferName, type BotOfferCard, type BotOfferDelivered, type BotOfferRecipient } from '../../../shared/bots/personal/offers'
import { botsClient } from '../../stores/botsStore'
import { errorText, personalBotsEvents } from '../../services/personalBotsClient'
import { Select } from '../ui/Select'

/**
 * An offered message (`bot_offer`, issue #2490) on the offering bot's message: its exact words, always as plain text.
 * On the computer it is for (a bot of another computer's chat, `forYou`), a pick of this computer's bots that take
 * offered messages and Send, which this computer checks and keeps (`bots.remote.offerSend`); anywhere else it only says
 * where it waits, or what the computer it is for said became of it (`waitingLine`). One state line each: sending, sent
 * (to whom, by Send or with no Send under the chat's grant), expired, or why not. A Send whose answer was lost is looked
 * up here by the offer's id (`bots.remote.offerState`) before Send is offered again.
 */

type Step =
  | { kind: 'reading' }
  | { kind: 'ready' }
  | { kind: 'sending' }
  | { kind: 'checking' }
  | { kind: 'sent'; delivered: BotOfferDelivered }
  | { kind: 'expired' }
  | { kind: 'refused'; text: string }

/** A bot the offering bot named, matched to one here by its name (any case); undefined when none matches. */
function named(recipients: readonly BotOfferRecipient[], to: string | undefined): string | undefined {
  const wanted = to?.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!wanted) return undefined
  return recipients.find((bot) => bot.name.replace(/\s+/g, ' ').trim().toLowerCase() === wanted)?.botId
}

/** Words for a refused Send: the computer's own, by its code; anything else as the error says it. */
function refusalText(cause: unknown): string {
  const code = (cause as { code?: unknown } | null)?.code
  return isBotOfferRefusal(code) ? BOT_OFFER_REFUSALS[code] : errorText(cause)
}

/** Whether a failed Send may still have been kept: its answer was lost on the way, not a refusal from the computer. */
function outcomeUnknown(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null)?.code
  return !isBotOfferRefusal(code) && code !== 'forbidden' && code !== 'invalid_params'
}

/**
 * Where an offer stands, in the chat of the bot that offered it (and on any device it is not for): what the device it
 * is for said (`card.state`), or `unknown` once it is past its time with nothing said.
 */
function waitingLine(card: BotOfferCard, at: string | undefined, remote: boolean, computer: string): { text: string; sent?: true } {
  const state = at ? offerShownState(card, at, Date.now()) : card.state ?? 'queued'
  const sentTo = card.sentTo ? plainOfferName(card.sentTo, '') : ''
  switch (state) {
    case 'delivered': return { text: sentTo ? `Sent to ${sentTo} on ${computer}` : `Sent on ${computer}`, sent: true }
    case 'busy': return { text: `Waiting on ${computer}, which took its limit this hour` }
    case 'expired': return { text: 'Expired before it was sent' }
    case 'unknown': return { text: `No word from ${computer}` }
    case 'unsupported': return { text: remote ? `Send it from ${computer}` : `Waiting on ${computer}, which won't say when it's sent` }
    default: return { text: remote ? `Send it from ${computer}` : `Waiting for you on ${computer}` }
  }
}

export function BotOfferRow({ card, botId, messageId, seq, at, remote }: { card: BotOfferCard; botId: string; messageId?: string; seq?: number; at?: string; remote: boolean }) {
  const computer = plainOfferName(card.computer, 'your other computer')
  const sendable = remote && card.forYou === true && messageId !== undefined && seq !== undefined
  const words = <p className="bot-offer-text" data-testid="bot-offer-text">{card.message}</p>
  if (!sendable) {
    const line = waitingLine(card, at, remote, computer)
    return <section className="bot-card bot-offer" aria-label="Offered message">
      <p className="bot-card-title">For a bot on {computer}</p>
      {words}
      <p className={line.sent ? 'bot-offer-state is-sent' : 'bot-offer-state'}>{line.text}</p>
    </section>
  }
  return <BotOfferSend card={card} botId={botId} messageId={messageId} seq={seq} words={words} />
}

function BotOfferSend({ card, botId, messageId, seq, words }: { card: BotOfferCard; botId: string; messageId: string; seq: number; words: ReactNode }) {
  // Undefined until this computer said which bots take offered messages.
  const [recipients, setRecipients] = useState<BotOfferRecipient[] | undefined>(undefined)
  const [picked, setPicked] = useState<string | undefined>(undefined)
  const [step, setStep] = useState<Step>({ kind: 'reading' })

  /** Where the offer stands here, and the bots it may go to. */
  const read = useCallback(async (): Promise<Step> => {
    try {
      const state = await botsClient().offerState(botId, [card.offerId])
      setRecipients(state.recipients)
      setPicked((current) => current ?? named(state.recipients, card.to) ?? (state.recipients.length === 1 ? state.recipients[0]!.botId : undefined))
      const delivered = state.delivered[card.offerId]
      return delivered ? { kind: 'sent', delivered } : state.expired?.includes(card.offerId) ? { kind: 'expired' } : { kind: 'ready' }
    } catch (cause) {
      return { kind: 'refused', text: errorText(cause) }
    }
    // Read again when the offering computer says what became of it (sent here with no Send, under the chat's grant).
  }, [botId, card.offerId, card.to, card.state])

  useEffect(() => {
    let live = true
    // A Send under way keeps its own step.
    const load = () => void read().then((next) => { if (live) setStep((before) => (before.kind === 'sending' || before.kind === 'checking' ? before : next)) })
    load()
    // The chat's grant changed here: an offer made under one that ended has expired, even when the offering computer
    // is offline and can't say so.
    const off = personalBotsEvents().onChanged?.((event) => { if (event?.grant === botId) load() })
    return () => {
      live = false
      off?.()
    }
  }, [read, botId])

  const send = async () => {
    if (!picked) return
    setStep({ kind: 'sending' })
    try {
      const done = await botsClient().offerSend({ botId, messageId, seq, offerId: card.offerId, message: card.message, to: picked })
      setStep({ kind: 'sent', delivered: done.delivered })
    } catch (cause) {
      if (!outcomeUnknown(cause)) {
        setStep((cause as { code?: unknown } | null)?.code === 'offer_expired' ? { kind: 'expired' } : { kind: 'refused', text: refusalText(cause) })
        return
      }
      // The answer was lost: what this computer kept says whether it went, before Send is offered again.
      setStep({ kind: 'checking' })
      const next = await read()
      setStep(next.kind === 'ready' ? { kind: 'refused', text: refusalText(cause) } : next)
    }
  }

  const options = useMemo(() => (recipients ?? []).map((bot) => ({ value: bot.botId, label: bot.name })), [recipients])
  const busy = step.kind === 'reading' || step.kind === 'sending' || step.kind === 'checking'
  const sent = step.kind === 'sent' ? step.delivered : undefined
  return <section className="bot-card bot-offer" aria-label="Offered message" data-testid="bot-offer">
    <p className="bot-card-title">For a bot on this computer</p>
    {words}
    {sent
      ? <p className="bot-offer-state is-sent" role="status" title={new Date(sent.at).toLocaleString()}>Sent to {sent.to.name}</p>
      : step.kind === 'expired'
      ? <p className="bot-offer-state" role="status">{BOT_OFFER_REFUSALS.offer_expired}</p>
      : <>
        {recipients?.length === 0
          ? <p className="bot-offer-state" role="status">No bot here takes these. Turn it on in a bot's About.</p>
          : <div className="bot-offer-send">
            <Select<string> value={picked} onChange={setPicked} options={options} placeholder="Pick a bot" ariaLabel="Send to" disabled={busy} data-testid="bot-offer-to" />
            <button type="button" className="settings-btn" disabled={busy || !picked} onClick={() => void send()}>{step.kind === 'sending' ? 'Sending…' : 'Send'}</button>
          </div>}
        {step.kind === 'checking' && <p className="bot-offer-state" role="status">Checking whether it was sent…</p>}
        {step.kind === 'refused' && <p className="bot-offer-state is-refused" role="alert">{step.text}</p>}
      </>}
  </section>
}
