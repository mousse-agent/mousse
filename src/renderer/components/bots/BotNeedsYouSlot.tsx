import { createContext, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { BotChatMessage, BotSummary } from '../../../shared/bots/personal/chat'
import type { BotChatQuestion } from '../../../shared/bots/personal/questions'
import { ArrowUp, Shield } from '../../lib/icons'
import { sourceControlClient } from '../../lib/sourceControl'
import { botFileAskTitle, useBotFileAccess } from '../../stores/botFileAccessStore'
import { useBotsStore } from '../../stores/botsStore'
import { showBotOwnBrowser } from '../../stores/nativeBrowserStore'
import { RemoteProjectDialog } from '../RemoteProjectDialog'
import { BotActionCard } from './BotActionCard'
import { BotAskReplies } from './BotAskReplies'
import { BotFileAskReplies } from './BotFileAskReplies'
import { BotQuestionReplies } from './BotQuestionReplies'
import { BotServerAskReplies } from './BotServerAskReplies'
import { NeedsYouStore, openQuestionsOf, type NeedsYouAnswer, type NeedsYouView } from './needsYouSlot'

/**
 * The needs-you slot above a bot chat's message box (docs/plans/bot-one-person.md): one thing that waits on the owner at
 * a time, drawn by its own card, the oldest first; the one on screen stays until it is settled. Each source wraps its
 * card in `NeedsYouItem`, which registers it and draws it into the slot while it is the one shown.
 */

interface SlotContext {
  store: NeedsYouStore
  /** Where the item on screen is drawn: the slot's own element, once it is mounted. */
  target: HTMLElement | null
  setTarget(element: HTMLElement | null): void
}

const NeedsYouContext = createContext<SlotContext | null>(null)

/** The slot's registry for one bot's chat, given to everything drawn in it. */
export function NeedsYouProvider({ store, children }: { store: NeedsYouStore; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null)
  return <NeedsYouContext.Provider value={{ store, target, setTarget }}>{children}</NeedsYouContext.Provider>
}

const NO_VIEW: NeedsYouView = { count: 0 }
const noSubscribe = () => () => {}

/** What the slot shows now (the item on screen, how many wait, the only one): for the slot and the composer. */
export function useNeedsYouView(): NeedsYouView {
  const slot = useContext(NeedsYouContext)
  return useSyncExternalStore(slot?.store.subscribe ?? noSubscribe, slot?.store.snapshot ?? (() => NO_VIEW))
}

/**
 * One thing that waits on the owner. While it has a card (`children`) it is in the slot's queue; it is drawn there only
 * while it is the one shown. `at`: when it started waiting (ms), when known. `answer`: a plain question typed words may
 * answer. Outside a chat's slot the card is drawn where it is.
 */
export function NeedsYouItem({ itemKey, at, answer, children }: { itemKey: string; at?: number; answer?: NeedsYouAnswer; children: ReactNode }) {
  const slot = useContext(NeedsYouContext)
  const present = children !== null && children !== undefined && children !== false
  const store = slot?.store
  // Registered for as long as it has a card; its time and answer are kept up to date without moving it in the queue.
  useLayoutEffect(() => {
    if (!store || !present) return
    return () => store.set(itemKey, null)
  }, [store, itemKey, present])
  useLayoutEffect(() => {
    if (store && present) store.set(itemKey, { ...(at !== undefined ? { at } : {}), ...(answer ? { answer } : {}) })
  }, [store, itemKey, present, at, answer])
  const view = useNeedsYouView()
  if (!slot) return <>{children}</>
  return present && view.current === itemKey && slot.target ? createPortal(children, slot.target) : null
}

/** The slot itself: the item on screen, and how many more wait after it. Takes no room while nothing waits. */
export function BotNeedsYouSlot() {
  const slot = useContext(NeedsYouContext)
  const view = useNeedsYouView()
  // Once drawn, the item stays on screen until it is settled: what arrives meanwhile, even older, shows after it.
  useEffect(() => { slot?.store.markShown(view.current) }, [slot, view.current])
  if (!slot) return null
  const more = view.count - 1
  return <section className="bot-needs-you" aria-label="Needs you" hidden={view.count === 0}>
    <div ref={slot.setTarget} className="bot-needs-you-item" />
    {more > 0 && <p className="bot-needs-you-more" role="status">{more} more after this</p>}
  </section>
}

/** When a message started waiting, for the slot's order. */
const atOf = (message: BotChatMessage) => {
  const ms = Date.parse(message.at)
  return Number.isFinite(ms) ? ms : undefined
}

/** The head of an item about a message: its line, what else it offers (Skip), and a button that shows the message in the chat. */
function ItemHead({ children, extra, onShow }: { children: ReactNode; extra?: ReactNode; onShow(): void }) {
  return <div className="bot-needs-you-head">
    <div className="bot-needs-you-line">{children}</div>
    {extra}
    <button type="button" className="bot-needs-you-show" title="Show in chat" aria-label="Show in chat" onClick={onShow}><ArrowUp size={14} aria-hidden /></button>
  </div>
}

/**
 * The questions one bot message asked, as one item: each one's words and answers (numbered when there are several), and
 * Skip, which closes them all with no answer. "Other…" (or "Reply…") puts the question above the composer to answer in
 * the owner's own words.
 */
export function NeedsYouQuestions({ bot, message, answer, onShow, onOther }: {
  bot: Pick<BotSummary, 'id'>
  message: BotChatMessage
  answer?: NeedsYouAnswer
  onShow(): void
  onOther(questionId: string | undefined): void
}) {
  const questions = openQuestionsOf(message)
  const several = (message.questions?.length ?? 1) > 1
  const store = useBotsStore.getState
  const [skipping, setSkipping] = useState(false)
  const skip = async () => {
    if (skipping) return
    setSkipping(true)
    try {
      for (const question of questions) if (!(await store().skipQuestion(bot.id, question.questionId))) break
    } finally {
      setSkipping(false)
    }
  }
  // An older service sends no words of its own: the message's words up to its plain copy of the answers say it.
  const words = (question: BotChatQuestion) => question.words ?? (message.plainFrom !== undefined ? message.text.slice(0, message.plainFrom) : message.text).trim()
  const card = questions.length ? <div className="bot-needs-you-question">
    <ItemHead onShow={onShow} extra={<button type="button" className="bot-needs-you-skip" disabled={skipping} onClick={() => void skip()}>{skipping ? 'Skipping…' : 'Skip'}</button>}>
      <p className="bot-needs-you-words">{questions.length === 1 ? words(questions[0]!) : `${questions.length} questions`}</p>
    </ItemHead>
    {questions.map((question) => {
      const number = several ? (message.questions ?? []).findIndex((entry) => entry.questionId === question.questionId) + 1 : undefined
      return <div key={question.questionId}>
        {questions.length > 1 && <p className="bot-needs-you-subwords">{question.words ? `${number}. ${question.words}` : `Question ${number}`}</p>}
        <BotQuestionReplies question={question}
          {...(number !== undefined && questions.length > 1 ? { number } : {})}
          onAnswer={(choice) => store().answerQuestion(bot.id, question.questionId, choice)}
          onSendCard={(answers) => store().answerQuestion(bot.id, question.questionId, answers)}
          onOther={() => onOther(several ? question.questionId : undefined)} />
      </div>
    })}
  </div> : null
  const at = atOf(message)
  return <NeedsYouItem itemKey={`question:${message.id}`} {...(at !== undefined ? { at } : {})} {...(answer ? { answer } : {})}>{card}</NeedsYouItem>
}

/** A permission ask (a folder's, a server's, or another), by its usual card. */
export function NeedsYouAsk({ bot, message, onShow }: { bot: Pick<BotSummary, 'id' | 'name' | 'lives'>; message: BotChatMessage; onShow(): void }) {
  const store = useBotsStore.getState
  const ask = message.ask?.status === 'open' ? message.ask : undefined
  const fileView = useBotFileAccess((s) => (ask?.files ? s.views[bot.id] : undefined))
  // A bot of another computer saves its memory there: the folder is picked by browsing that computer's.
  const [pickingFolder, setPickingFolder] = useState(false)
  const at = atOf(message)
  if (!ask) return null
  const title = ask.files ? botFileAskTitle(ask, fileView) : undefined
  const card = <div className="bot-needs-you-ask">
    <ItemHead onShow={onShow}><p className="bot-bubble-ask"><Shield size={14} aria-hidden /><span>{title ? <strong>{title}</strong> : <>Wants to <strong>{ask.title}</strong></>}</span></p></ItemHead>
    {ask.files ? <BotFileAskReplies botId={bot.id} ask={{ ...ask, files: ask.files }} onDecline={() => store().answer(bot.id, ask.askId, 'not_now')} />
      : ask.server ? <BotServerAskReplies botId={bot.id} ask={{ ...ask, server: ask.server }} local={!bot.lives} onDecline={() => store().answer(bot.id, ask.askId, 'not_now')} />
        : <BotAskReplies ask={ask}
          onAnswer={async (answer) => {
            await store().answer(bot.id, ask.askId, answer)
            // The service refused it ("Allow this on the computer."): Allow stays off, with why.
            const after = useBotsStore.getState()
            return after.errorBotId === bot.id && after.error ? after.error : undefined
          }}
          onExport={() => (bot.lives ? setPickingFolder(true) : store().exportMemory(bot.id, ask.askId))} />}
    {pickingFolder && bot.lives && <RemoteProjectDialog
      deviceName={bot.lives.name}
      recents={[]}
      title={`Save ${bot.name}’s memory on ${bot.lives.name}`}
      submitLabel="Save here"
      browse={(path) => sourceControlClient.browse(bot.lives!.node, path)}
      onSubmit={(dir) => store().exportMemoryTo(bot.id, ask.askId, dir)}
      onClose={() => setPickingFolder(false)} />}
  </div>
  return <NeedsYouItem itemKey={`ask:${ask.askId}`} {...(at !== undefined ? { at } : {})}>{card}</NeedsYouItem>
}

/** A held action waiting to be sent, by its full review card: masked details, hidden paths, repeat warnings, Send and Not now. */
export function NeedsYouAction({ bot, message, onShow }: { bot: Pick<BotSummary, 'id' | 'name'>; message: BotChatMessage; onShow(): void }) {
  const action = message.action?.status === 'open' ? message.action : undefined
  if (!action) return null
  const asked = Date.parse(action.askedAt ?? message.at)
  return <NeedsYouItem itemKey={`action:${action.actionId}`} {...(Number.isFinite(asked) ? { at: asked } : {})}>
    <div className="bot-needs-you-action">
      <ItemHead onShow={onShow}><p className="bot-needs-you-words">Waiting for you to send this</p></ItemHead>
      <BotActionCard card={action} botId={bot.id} botName={bot.name} messageId={message.id} />
    </div>
  </NeedsYouItem>
}

/** A browser step the bot handed to the owner (a captcha, a sign-in): open its tab, then Resume. */
export function NeedsYouBrowser({ bot, message, onShow }: { bot: Pick<BotSummary, 'id'>; message: BotChatMessage; onShow(): void }) {
  const browserAsk = message.browserAsk?.status === 'open' ? message.browserAsk : undefined
  const at = atOf(message)
  if (!browserAsk) return null
  return <NeedsYouItem itemKey={`browser:${browserAsk.askId}`} {...(at !== undefined ? { at } : {})}>
    <div className="bot-needs-you-browser">
      <ItemHead onShow={onShow}><p className="bot-needs-you-words">{browserAsk.reason}</p></ItemHead>
      <div className="bot-ask-replies bot-question-replies">
        <div className="bot-ask-buttons" role="group" aria-label="Browser request">
          <button type="button" onClick={() => showBotOwnBrowser(bot.id, browserAsk.threadId, browserAsk.tabId)}>Open tab</button>
          <button type="button" className="is-primary" onClick={() => { void useBotsStore.getState().resumeBrowserAsk(bot.id, browserAsk.workId, browserAsk.askId) }}>Resume</button>
        </div>
      </div>
    </div>
  </NeedsYouItem>
}
