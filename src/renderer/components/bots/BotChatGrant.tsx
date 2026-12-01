import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BOT_GRANT_REFUSALS,
  MAX_CHAT_GRANT_RECIPIENTS,
  isBotGrantRefusal,
  type BotChatGrantEnd,
  type BotChatGrantView,
  type BotOfferRecipient
} from '../../../shared/bots/personal/offers'
import { botsClient } from '../../stores/botsStore'
import { errorText, personalBotsEvents } from '../../services/personalBotsClient'
import { useComposerNotice, type ComposerNoticeProps } from '../ComposerNotice'
import { Check, Link2 } from '../../lib/icons'
import { useDismiss } from './BotEmoji'

/**
 * "Allow for this chat" (issue #2490 stage 2), in the chat of a bot of another computer: the composer's link button
 * picks bots of this computer that bot may message, and allows the chat for them; while it is allowed, the line above
 * the composer says who it can reach and for how long, with End access. Another window shows that line only. This
 * computer keeps the grant and decides everything (`bots.remote.grantOpen`); the window only shows what it says.
 */

export interface ChatGrantState {
  grant: BotChatGrantView | undefined
  /** Why the grant this window last saw open ended, when this window did not end it; until dismissed or it opens again. */
  ended: BotChatGrantEnd | undefined
  dismiss(): void
  set(next: BotChatGrantView): void
}

/**
 * The chat's grant as this window sees it, read again when it opens, changes or ends anywhere here, or the bot's
 * computer comes back. This computer keeps the grant, so it is read while that computer is offline too: an end then
 * (the connection dropped) is still told once it is back.
 */
export function useChatGrant(botId: string, live: boolean, reachable: boolean): ChatGrantState {
  const [grant, setGrant] = useState<BotChatGrantView | undefined>(undefined)
  const [ended, setEnded] = useState<BotChatGrantEnd | undefined>(undefined)
  // The last open grant this window saw, to tell an end it did not ask for.
  const seen = useRef<BotChatGrantView | undefined>(undefined)
  // A read asked for later wins over one that answers late.
  const asked = useRef(0)
  const read = useCallback(() => {
    const ask = ++asked.current
    void botsClient().grantState(botId).then((next) => { if (asked.current === ask) setGrant(next) }, () => undefined)
  }, [botId])
  useEffect(() => {
    setGrant(undefined)
    setEnded(undefined)
    seen.current = undefined
    if (!live) return
    read()
    return personalBotsEvents().onChanged?.((event) => {
      if (event?.grant === botId || (event?.reread && (!event.botId || event.botId === botId))) read()
    })
  }, [botId, live, read])
  // Back from offline: whether that computer takes grants is read again with it.
  const wasReachable = useRef(reachable)
  useEffect(() => {
    const back = reachable && !wasReachable.current
    wasReachable.current = reachable
    if (live && back) read()
  }, [live, reachable, read])
  useEffect(() => {
    if (grant?.active) {
      seen.current = grant
      setEnded(undefined)
      return
    }
    // Not read yet: what was seen stands.
    if (!grant) return
    const was = seen.current
    seen.current = undefined
    if (was && grant.ended && !(was.mine && grant.ended === 'ended')) setEnded(grant.ended)
  }, [grant])
  const set = useCallback((next: BotChatGrantView) => {
    asked.current += 1
    setGrant(next)
  }, [])
  const dismiss = useCallback(() => setEnded(undefined), [])
  return { grant, ended, dismiss, set }
}

/** "Alpha", "Alpha and Beta", "Alpha, Beta and Gamma", "Alpha, Beta and 3 more". */
export function grantNames(recipients: readonly BotOfferRecipient[]): string {
  const names = recipients.map((bot) => bot.name)
  if (names.length <= 1) return names[0] ?? ''
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`
}

/** Why access ended, in a few words, for the line a window shows once it does. */
const ENDED_LINES: Record<BotChatGrantEnd, string> = {
  ended: 'Access was ended',
  left: 'The window that allowed it left the chat',
  closed: 'The window that allowed it closed',
  idle: 'Nothing was sent for 10 minutes',
  expired: 'The hour is up',
  offline: 'The connection dropped',
  private: 'A bot it could message was made private',
  blocked: 'That computer was blocked',
  removed: 'That bot is no longer shared here'
}

/** Whole minutes left until `endsAt`, at least 1 while it is open. */
function minutesLeft(endsAt: string | undefined, now: number): number | undefined {
  const at = endsAt ? Date.parse(endsAt) : Number.NaN
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - now) / 60_000)) : undefined
}

/** The time now, again every 30 seconds while `on`: a minute count that moves calmly. */
function useMinuteClock(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [on])
  return now
}

/**
 * The line above the composer while the chat is allowed (who, time left, End access in the window that allowed it,
 * "Allowed in another window" in any other), and once after it ends for a reason this window did not give.
 */
export function BotChatGrantNotice({ botName, state, onEnd }: { botName: string; state: ChatGrantState; onEnd(): Promise<void> }) {
  const { grant, ended, dismiss } = state
  const active = grant?.active === true
  const now = useMinuteClock(active)
  const [ending, setEnding] = useState(false)
  const end = async () => {
    setEnding(true)
    try {
      await onEnd()
    } finally {
      setEnding(false)
    }
  }
  const icon = <Link2 size={14} strokeWidth={1.8} aria-hidden="true" />
  let notice: ComposerNoticeProps | null = null
  if (grant?.active) {
    const names = grantNames(grant.recipients)
    const left = minutesLeft(grant.endsAt, now)
    const title = `${botName} can message ${names} here`
    notice = grant.mine
      ? {
          tone: 'info',
          icon,
          title,
          ...(left !== undefined ? { detail: `${left} min left` } : {}),
          tooltip: `What ${botName} offers ${names} in a turn you started here is sent with no Send. It ends when you end it, leave this chat, or send nothing for 10 minutes, and after an hour.`,
          label: 'Allowed for this chat',
          actions: [{ label: 'End access', onClick: () => void end(), busy: ending, blocked: ending }]
        }
      : { tone: 'info', icon, title, detail: 'Allowed in another window', label: 'Allowed for this chat' }
  } else if (ended) {
    notice = { tone: 'info', icon, title: `${botName} can't message bots here now`, detail: ENDED_LINES[ended], label: 'Access ended', onDismiss: dismiss }
  }
  useComposerNotice(notice)
  return null
}

/**
 * The composer's link button and its pick of this computer's bots that take offered messages, with "Allow for this
 * chat". Not shown before the grant was read, to a computer from before grants, or in a window that did not allow an
 * open one.
 */
export function BotChatGrantButton({ botId, botName, grant, onGrant, field }: {
  botId: string
  botName: string
  grant: BotChatGrantView | undefined
  onGrant(next: BotChatGrantView): void
  field(): HTMLTextAreaElement | null
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  const refocus = useCallback(() => field()?.focus(), [field])
  useDismiss(open, close, root, refocus)
  if (!grant || grant.unsupported || (grant.active && !grant.mine)) return null
  const label = grant.active ? `Change which bots ${botName} can message` : `Let ${botName} message bots here`
  return <div className="bot-grant" ref={root}>
    <button type="button" className="composer-icon-btn bot-grant-button" data-on={grant.active || undefined} title={label} aria-label={label} aria-expanded={open} aria-haspopup="dialog"
      onMouseDown={(event) => event.preventDefault()} onClick={() => setOpen((was) => !was)}>
      <Link2 size={16} strokeWidth={2} />
    </button>
    {open && <BotChatGrantPicker botId={botId} botName={botName} grant={grant} onDone={(next) => { onGrant(next); setOpen(false); refocus() }} />}
  </div>
}

type PickState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'refused'; text: string }

function BotChatGrantPicker({ botId, botName, grant, onDone }: { botId: string; botName: string; grant: BotChatGrantView; onDone(next: BotChatGrantView): void }) {
  // Undefined until this computer said which of its bots take offered messages.
  const [recipients, setRecipients] = useState<BotOfferRecipient[] | undefined>(undefined)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(grant.active ? grant.recipients.map((bot) => bot.botId) : []))
  const [state, setState] = useState<PickState>({ kind: 'idle' })
  const allowed = grant.active
  useEffect(() => {
    let live = true
    void botsClient().offerState(botId, []).then((answer) => {
      if (!live) return
      setRecipients(answer.recipients)
      // The only one is picked already; a bot that no longer takes these (made private meanwhile) is not.
      const ids = new Set(answer.recipients.map((bot) => bot.botId))
      if (!allowed && answer.recipients.length === 1) setPicked(ids)
      else setPicked((before) => new Set([...before].filter((id) => ids.has(id))))
    }, (cause) => { if (live) setState({ kind: 'refused', text: errorText(cause) }) })
    return () => { live = false }
  }, [botId, allowed])
  const toggle = (id: string) => setPicked((before) => {
    const next = new Set(before)
    if (!next.delete(id)) next.add(id)
    return next
  })
  const allow = async () => {
    setState({ kind: 'saving' })
    try {
      onDone(await botsClient().grantOpen(botId, [...picked]))
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code
      setState({ kind: 'refused', text: isBotGrantRefusal(code) ? BOT_GRANT_REFUSALS[code] : errorText(cause) })
    }
  }
  const full = picked.size >= MAX_CHAT_GRANT_RECIPIENTS
  return <div className="bot-grant-pick" role="dialog" aria-label={`Bots ${botName} can message`}>
    {recipients?.length === 0 && <p className="bot-grant-note">No bot here takes messages from other computers&apos; bots.</p>}
    {!!recipients?.length && <>
      <p className="bot-grant-note">{botName}&apos;s messages to these go in with no Send while you&apos;re in this chat.</p>
      <div className="bot-grant-rows" role="group" aria-label="Bots on this computer">
        {recipients.map((bot) => {
          const on = picked.has(bot.botId)
          return <button key={bot.botId} type="button" role="checkbox" aria-checked={on} className="bot-grant-row" disabled={!on && full} onClick={() => toggle(bot.botId)}>
            <span>{bot.name}</span>
            {on && <Check size={14} strokeWidth={2} aria-hidden="true" />}
          </button>
        })}
      </div>
      <button type="button" className="settings-btn bot-grant-allow" disabled={!picked.size || state.kind === 'saving'} onClick={() => void allow()}>
        {state.kind === 'saving' ? 'Allowing…' : 'Allow for this chat'}
      </button>
    </>}
    {state.kind === 'refused' && <p className="bot-grant-note is-refused" role="alert">{state.text}</p>}
  </div>
}
