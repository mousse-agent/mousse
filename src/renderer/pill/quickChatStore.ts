import { create } from 'zustand'
import type { ChatMessage, OrchestratorResponse, PendingUserQuestions, TurnPause, TurnState } from '../../shared/types'
import type { BotChatToastSink, PillBotChat } from './pillBotChat'
import { currentPillBot } from './pillBots'
import { isQualifiedId } from '../../shared/threadRef'
import { meetingHoldsPill } from './pillMeeting'
import { usePillStore, type PillState } from './pillStore'
import { releaseTypingFocus } from './pillVisibility'
import { mergeMessages, replyOf, turnGoing, upsertMessage } from './quickChatReply'

/**
 * Where the reply toast stands: on screen; out of the way after its time or while Quick chat is closed with the run
 * going, and back when there is something new (`hidden`); or closed with × (`dismissed`), which stays closed.
 */
export type QuickChatToastShown = 'shown' | 'hidden' | 'dismissed'

export interface QuickChatToast {
  /** What was asked, the toast's first line. */
  question: string
  /** The reply so far. */
  reply: string
  /** `paused`: the run waits for a provider usage limit to reset. */
  status: 'working' | 'paused' | 'done' | 'error'
  /** With `error`: what went wrong, in the app's words. */
  error?: string
  /** With `paused`: the limit, when the turn said it (a message held behind a pause does not). */
  pause?: TurnPause
  /** With a bot's own chat (`chatBotId`): what its reply waits for. */
  waiting?: 'answer' | 'offline' | 'paused'
  /** An open question or approval of the thread: the toast shows its choices and stays until it is answered. */
  ask?: PendingUserQuestions
  shown: QuickChatToastShown
}

/**
 * One Quick chat (plan §6.3): an ordinary No project thread, answered as the pill's bot, made by its first Send. The
 * pill follows only this thread (`pill.setCurrentThread`), never selects it, and opens it in Mousse through
 * `pill.openThread`. A bot of another computer answers no thread here: Quick chat talks in its own chat (`chatBotId`).
 */
export interface QuickChatState {
  /** The composer is open. */
  open: boolean
  /** Voice chat is running (C5): its toast shows as it does under the composer. */
  voice: boolean
  /**
   * The bot whose own chat voice chat talks in. Voice chat never makes a Quick chat thread: the toast shows its turns
   * (`voiceToast`), and Open in Mousse opens that bot's chat.
   */
  voiceBotId: string | null
  /** What is typed in the composer. */
  draft: string
  /** The thread, once the first Send made it. */
  threadId: string | null
  /** The bot the thread is answered as. */
  botId: string | null
  /** The bot of another computer in whose own chat Quick chat talks; it then has no thread. */
  chatBotId: string | null
  /** The first Send is making the thread. */
  creating: boolean
  /** The thread's messages as they arrive. */
  messages: ChatMessage[]
  /** The ids the thread had when the message the toast answers was sent: none of them is its reply. */
  before: ReadonlySet<string>
  /**
   * The messages sent whose turns have not ended, oldest first. The toast follows the first. A message sent while a
   * reply runs waits its turn (the thread queues it as a turn of its own); typed Quick chat sends only after it ends.
   */
  unanswered: Array<{ question: string; before: ReadonlySet<string>; acked: boolean }>
  /** The turn of the first unanswered message has been seen running, or its send was taken, so its end is that turn's end. */
  turnSeen: boolean
  /**
   * The turn whose end was counted last (its id, null when the end named none), until a turn is seen running or a new
   * message starts the toast. The same end told again (`completed`, then `idle`) is not counted twice.
   */
  endedTurn: { turnId: string | null } | null
  /** The thread's latest turn state as main forwards it. Voice chat follows the reply's turn by it. */
  turn: TurnState | null
  toast: QuickChatToast | null
  setDraft(draft: string): void
}

const initial = (): Omit<QuickChatState, 'setDraft'> => ({
  open: false,
  voice: false,
  voiceBotId: null,
  draft: '',
  threadId: null,
  botId: null,
  chatBotId: null,
  creating: false,
  messages: [],
  before: new Set(),
  unanswered: [],
  turnSeen: false,
  endedTurn: null,
  turn: null,
  toast: null
})

export const useQuickChatStore = create<QuickChatState>()((set) => ({
  ...initial(),
  setDraft: (draft) => set({ draft })
}))

/** Resets Quick chat, for tests. */
export function resetQuickChat(): void {
  releaseBotChat()
  useQuickChatStore.setState(initial())
}

const quick = () => useQuickChatStore.getState()
const patchToast = (toast: Partial<QuickChatToast>) =>
  useQuickChatStore.setState((state) => ({ toast: state.toast ? { ...state.toast, ...toast } : state.toast }))

const report = (what: string) => (error: unknown) => console.error(`Quick chat could not ${what}:`, error)

/** A failure's words for a toast: without the `[code]` the service puts first, as the Inbox shows a run's error. */
function shownError(message: string | undefined, fallback: string): string {
  return message?.replace(/^\[[a-z0-9_.-]+\]\s*/i, '').trim() || fallback
}

/** The words of an error for a toast: its message, without a stack. */
function errorText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === 'object' && error && 'message' in error ? String((error as { message: unknown }).message) : ''
  return shownError(message, fallback)
}

/**
 * The bead's signs for the thread (B2's `setSigns`): working while its turn runs, waiting for you while it asks, and
 * reply ready when its reply came while Quick chat was closed and has not been seen yet (kept apart, `markUnseen`).
 */
function syncSigns(): void {
  const { toast } = quick()
  const waiting = Boolean(toast?.ask) || toast?.waiting === 'answer'
  usePillStore.getState().setSigns({ working: toast?.status === 'working' && !waiting, waiting })
}

useQuickChatStore.subscribe((state, previous) => {
  if (state.toast !== previous.toast) syncSigns()
})

/** Counts Quick chats the pill let go of, so a thread made for one that has ended is not taken by the next. */
let session = 0

/** The bot's chat Quick chat follows for `chatBotId`. */
let botChat: { botId: string; chat: PillBotChat } | null = null

function releaseBotChat(): void {
  botChat?.chat.release()
  botChat = null
}

/** Forgets the thread or bot chat: the pill stops following it. It stays as it is (rule 3). */
function forgetThread(): void {
  session += 1
  releaseBotChat()
  const { threadId } = quick()
  useQuickChatStore.setState({ ...initial(), open: quick().open, voice: quick().voice, voiceBotId: quick().voiceBotId, draft: quick().draft })
  usePillStore.getState().setPanel({ toastHeight: 0 })
  if (threadId) void window.mousse.pill.setCurrentThread(null).catch(report('stop following its thread'))
}

/**
 * Whether the followed thread or chat is answered as another bot than the pill's now (it was changed after it started).
 * Its Quick chat is over: it never comes back, and the next Send starts a new thread with the pill's bot.
 */
export function quickChatBotChanged(botId: string | null, pill: Pick<PillState, 'bots' | 'look' | 'elsewhereUnread'>): boolean {
  // Null only for a chosen bot of another computer that can't be listed now: that is still the pill's bot.
  const unlisted = pill.elsewhereUnread && isQualifiedId(pill.look.botId) ? pill.look.botId : undefined
  const now = currentPillBot(pill.bots, pill.look.botId, pill.elsewhereUnread)?.id ?? unlisted
  return Boolean(botId && now && botId !== now)
}

const botChanged = () => quickChatBotChanged(quick().botId ?? quick().chatBotId, usePillStore.getState())

/** Whether the thread still needs the pill: a run going or paused at a usage limit, or a question or approval open. */
function threadNeedsPill(): boolean {
  const { toast, creating } = quick()
  return creating || Boolean(toast && (toast.status === 'working' || toast.status === 'paused' || toast.ask || toast.waiting === 'answer'))
}

/**
 * Opens Quick chat: the bead grows into the composer and takes focus to type (rule 10). A Quick chat already open
 * only takes focus again. A new Quick chat starts a new thread on its first Send, so a thread followed after closing is
 * let go, unless it still needs the pill (an open question or approval, a reply on its way, a paused run). Then
 * that Quick chat comes back instead: main forwards one thread's events to the pill, so a new one would leave the
 * question with no word in the pill (rule 14). Once it settles, the next Quick chat is new. A thread answered as a bot
 * the pill no longer shows never comes back: the composer is a new Quick chat with the pill's bot, and the old thread's
 * toast (with Open in Mousse) stays above it until its first Send lets that thread go.
 */
export function openQuickChat(): void {
  // A meeting recording keeps the pill until it stops (rule 8): the pill says so and the composer does not open.
  if (meetingHoldsPill('Quick chat')) return
  // Voice chat gives way to the composer; what it said stays in the bot's chat.
  endQuickChatVoice()
  if (quick().open) {
    void window.mousse.pill.focusForTyping(true).catch(report('take focus'))
    return
  }
  if (threadNeedsPill()) {
    if (quick().toast) patchToast({ shown: 'shown' })
  } else if (quick().threadId || quick().chatBotId) forgetThread()
  useQuickChatStore.setState({ open: true, draft: '' })
  usePillStore.getState().setSigns({ replyReady: false })
  usePillStore.getState().setMode('quickChat')
  void window.mousse.pill.focusForTyping(true).catch(report('take focus'))
}

/**
 * Closes Quick chat (Esc, or the face). The conversation is over and its thread stays as it is, under No project.
 * Focus goes back to the app behind. A run still going carries on: the bead shows it working, and its reply comes as a
 * toast beside the bead.
 */
export function closeQuickChat(): void {
  if (!quick().open) return
  useQuickChatStore.setState({ open: false, draft: '' })
  usePillStore.getState().setMode('rest')
  void releaseTypingFocus()
  if (threadNeedsPill()) {
    // An open question stays on screen beside the bead until it is answered; a reply on its way shows when it comes.
    const { toast } = quick()
    if (!toast?.ask && toast?.waiting !== 'answer') patchToast({ shown: 'hidden' })
  } else forgetThread()
}

/**
 * Voice chat (C5) starts talking in the bot's own chat. An open composer gives way, and focus goes back to the app
 * behind: nothing is typed (rule 10). A Quick chat followed until now is let go: its thread keeps any run going, and the
 * toast beside the bead is voice chat's from now on.
 */
export function startQuickChatVoice(botId: string): void {
  if (quick().open) closeQuickChat()
  if (quick().threadId || quick().chatBotId || quick().toast) forgetThread()
  useQuickChatStore.setState({ voice: true, voiceBotId: botId })
  usePillStore.getState().setSigns({ replyReady: false })
}

/**
 * Voice chat stopped (End, Esc, the shortcut, a change of bot, a composer opened). The conversation stays in the bot's
 * chat (rule 6), and its toast goes with the session.
 */
export function endQuickChatVoice(): void {
  if (!quick().voice) return
  useQuickChatStore.setState({ voice: false, voiceBotId: null })
  forgetThread()
}

/**
 * The toast of voice chat in the bot's chat: what was said, and the reply as the bot writes it. Each call does nothing
 * once voice chat has ended.
 */
export const voiceToast = {
  show(question: string): void {
    if (!quick().voiceBotId) return
    useQuickChatStore.setState({ toast: { question, reply: '', status: 'working', shown: 'shown' } })
  },
  reply(reply: string): void {
    if (quick().voiceBotId && quick().toast?.reply !== reply) patchToast({ reply })
  },
  end(error?: string): void {
    if (!quick().voiceBotId) return
    patchToast(error ? { status: 'error', error: shownError(error, 'The reply did not come.'), shown: 'shown' } : { status: 'done' })
  },
  fail(question: string, error: unknown): void {
    if (quick().voiceBotId) showError(question, errorText(error, 'The message could not be sent.'))
  }
}

/** Sends what is typed. The first Send makes the thread; later ones go to the same thread. Nothing typed sends nothing. */
export async function sendQuickChat(): Promise<void> {
  const text = quick().draft.trim()
  if (!text || !quick().open || quick().creating) return
  // The pill's bot changed since this thread started: the message starts a new thread with the new bot.
  if (botChanged()) forgetThread()
  if (quick().toast?.status === 'working') return
  // With no bot to take it, or its computer offline, what is typed stays for later.
  const pill = usePillStore.getState()
  const bot = currentPillBot(pill.bots, pill.look.botId, pill.elsewhereUnread)
  if (!bot || bot.lives?.offline) {
    showError(text, bot?.lives ? `${bot.lives.name} is offline.` : NOT_READY)
    return
  }
  useQuickChatStore.setState({ draft: '' })
  // A refusal shows in the toast.
  await sendQuickChatText(text).catch(() => undefined)
}

const NOT_READY = "The pill's bot is not ready yet. Try again in a moment."

/** A message the pill could not send. The toast already says why. */
class QuickChatSendError extends Error {}

/**
 * Sends one message of this Quick chat, typed or spoken (`spoken`, rule 6: the same path as Send). The first message
 * makes the thread; later ones go to the same thread. Resolves once the thread has taken it, saved or queued, and
 * rejects when it was refused or its Quick chat ended first; a refusal shows in the toast.
 */
export async function sendQuickChatText(text: string, options: { spoken?: true } = {}): Promise<void> {
  if (botChanged()) forgetThread()
  const state = quick()
  let threadId = state.threadId
  if (!threadId) {
    const pill = usePillStore.getState()
    const bot = currentPillBot(pill.bots, pill.look.botId, pill.elsewhereUnread)
    if (!bot) throw failure(text, NOT_READY)
    if (bot.lives) return sendToBotChat(bot.id, text, options)
    useQuickChatStore.setState({ creating: true })
    const mine = session
    try {
      // Made without selecting it (plan §6.1): `threads:select` would switch the main window. Not `started`: that marks a
      // thread whose first message must be bound to the model and mode a composer shows (`first_send_unbound`), and the
      // pill shows neither. The thread is listed once its first message is saved.
      const thread = await window.mousse.threads.create(undefined, undefined, { answeredAs: { botId: bot.id, kind: 'quick_chat' } })
      threadId = thread.id
      // The Quick chat it was made for has ended meanwhile: its thread is not the next one's, and the message is not sent.
      if (session !== mine) throw new QuickChatSendError('The Quick chat ended before its message was sent.')
      // Main forwards the thread's messages, turn and asks to the pill once it is the pill's current thread.
      await window.mousse.pill.setCurrentThread(threadId)
    } catch (error) {
      if (error instanceof QuickChatSendError) throw error
      useQuickChatStore.setState({ creating: false })
      if (threadId) useQuickChatStore.setState({ threadId, botId: bot.id })
      throw failure(text, errorText(error, 'The Quick chat could not start.'))
    }
    useQuickChatStore.setState({ creating: false, threadId, botId: bot.id })
  }
  // Closed while the thread was being made, the message still goes: its reply comes beside the bead. Sent while an
  // earlier reply runs, it waits its turn: the toast keeps answering the earlier one until its turn ends.
  // `acked` is set once the thread has taken it, which is when its end may come with only an idle state.
  const sent = { question: text, before: new Set(quick().messages.map((message) => message.id)) as ReadonlySet<string>, acked: false }
  useQuickChatStore.setState((current) => {
    const answering = current.toast?.status === 'working' || current.toast?.status === 'paused'
    if (answering && current.unanswered.length > 0) return { unanswered: [...current.unanswered, sent] }
    return {
      unanswered: [sent],
      before: sent.before,
      turnSeen: false,
      endedTurn: null,
      toast: { question: text, reply: '', status: 'working', shown: current.open || current.voice ? 'shown' : 'hidden' }
    }
  })
  const unsent = () => useQuickChatStore.setState((current) => ({ unanswered: current.unanswered.filter((item) => item !== sent) }))
  let response: OrchestratorResponse
  try {
    response = await window.mousse.orchestrator.sendToThread(threadId, { content: text, await: 'ack', ...(options.spoken ? { spoken: true as const } : {}) })
  } catch (error) {
    const message = errorText(error, 'The message could not be sent.')
    unsent()
    if (quick().threadId === threadId) showError(text, message)
    throw new QuickChatSendError(message)
  }
  if (quick().threadId !== threadId) return
  // Refused: nothing ran. An error without that is a send that may have gone through (an answer lost on the way), as
  // the thread's composer reads it: the toast keeps working, and the thread's turn events say how it went.
  if (response.error && response.requestAcknowledged === false) {
    unsent()
    throw failure(text, errorText(response.error, 'The message could not be sent.'))
  }
  if (response.error) return
  sent.acked = true
  // Taken behind an earlier reply: that reply's turn is the one the toast follows.
  if (quick().unanswered[0] !== sent) return
  useQuickChatStore.setState({ turnSeen: true })
  // The thread is paused at a usage limit and the message waits behind it.
  if (response.heldByPause) patchToast({ status: 'paused' })
}

/** Sends one message of a Quick chat with a bot of another computer, to that bot's own chat. */
async function sendToBotChat(botId: string, text: string, options: { spoken?: true }): Promise<void> {
  const mine = session
  const ended = () => new QuickChatSendError('The Quick chat ended before its message was sent.')
  useQuickChatStore.setState((state) => ({
    chatBotId: botId,
    creating: true,
    toast: { question: text, reply: '', status: 'working', shown: state.open ? 'shown' : 'hidden' }
  }))
  try {
    if (botChat?.botId !== botId) {
      const { openPillBotChat } = await import('./pillBotChat')
      if (session !== mine) throw ended()
      const chat = await openPillBotChat(botId, botChatToast(mine), () => session === mine)
      // The Quick chat it was opened for has ended meanwhile: the message is not sent.
      if (session !== mine) {
        chat.release()
        throw ended()
      }
      botChat = { botId, chat }
    }
    useQuickChatStore.setState({ creating: false })
    await botChat.chat.send(text, options)
  } catch (error) {
    if (error instanceof QuickChatSendError || session !== mine) throw error
    useQuickChatStore.setState({ creating: false })
    throw failure(text, errorText(error, 'The message could not be sent.'))
  }
}

/** The toast of a Quick chat in a bot's chat. Each call does nothing once that Quick chat has ended. */
function botChatToast(mine: number): BotChatToastSink {
  const toast = () => (session === mine ? quick().toast : null)
  const watching = () => quick().open || quick().voice
  const end = (error?: string): void => {
    const now = toast()
    if (!now || now.status !== 'working') return
    if (error) {
      patchToast({ status: 'error', error: shownError(error, 'The reply did not come.'), waiting: undefined, shown: 'shown' })
      return
    }
    patchToast({ status: 'done', waiting: undefined, ...(!watching() && now.shown !== 'dismissed' ? { shown: 'shown' as const } : {}) })
    if (!watching() && now.reply) usePillStore.getState().setSigns({ replyReady: true })
  }
  return {
    show(question) {
      const now = toast()
      if (now) useQuickChatStore.setState({ toast: { question, reply: '', status: 'working', shown: watching() ? 'shown' : 'hidden' } })
    },
    reply(reply) {
      if (toast() && toast()?.reply !== reply) patchToast({ reply })
    },
    end,
    fail(question, error) {
      if (toast()) showError(question, errorText(error, 'The message could not be sent.'))
    },
    wait(on) {
      const now = toast()
      if (!now || now.waiting === on) return
      // A question brings the toast back, as a thread's ask does (rule 14).
      patchToast({ waiting: on, ...(on === 'answer' ? { shown: 'shown' as const } : {}) })
      if (!on) afterToastChange()
    }
  }
}

/** Shows why a message could not be sent in the toast, and returns the error its sender gets. */
function failure(question: string, error: string): QuickChatSendError {
  showError(question, error)
  return new QuickChatSendError(error)
}

function showError(question: string, error: string): void {
  useQuickChatStore.setState((state) => ({ toast: { question, reply: state.toast?.reply ?? '', status: 'error', error, shown: 'shown' } }))
}

/**
 * Stops the thread's run (the composer's Stop). The toast's reply ends here whatever the service answers, so a reply
 * that never ends (a send whose answer was lost and whose message never arrived) cannot hold the pill: Send comes back,
 * and closing lets the thread go. The thread keeps what it had; Open in Mousse shows it.
 */
export function stopQuickChat(): void {
  const { threadId, toast, chatBotId, creating } = quick()
  // The bot's chat was still opening, so nothing was sent: the words go back into the composer.
  if (chatBotId && creating) {
    forgetThread()
    if (toast && !quick().draft) useQuickChatStore.setState({ draft: toast.question })
    return
  }
  botChat?.chat.stop()
  if (threadId) void window.mousse.orchestrator.abort(threadId).catch(report('stop the run'))
  useQuickChatStore.setState({ unanswered: [] })
  if (toast && (toast.status === 'working' || toast.status === 'paused')) patchToast({ status: 'done', ask: undefined, pause: undefined, waiting: undefined })
}

/** Answers the open question or approval with one of its choices, through the same call the main window uses. */
export async function answerQuickChat(optionId: string): Promise<void> {
  const { threadId, toast } = quick()
  const ask = toast?.ask
  const question = ask?.questions[0]
  if (!threadId || !ask || !question) return
  try {
    const outcome = await window.mousse.orchestrator.answerQuestionsDetailed(ask.requestId, { [question.id]: optionId }, threadId)
    // Not through yet, or refused on the way: the question still waits, and stays on the toast.
    if (!outcome.ok && (outcome.reason === 'not_sent' || outcome.reason === 'failed')) throw new Error(outcome.message ?? 'The answer was not sent.')
  } catch (error) {
    report('answer')(error)
    return
  }
  // Answered, or answered elsewhere or closed meanwhile: either way it is no longer this toast's to answer.
  if (quick().toast?.ask?.requestId === ask.requestId) patchToast({ ask: undefined })
  afterToastChange()
}

/** Shows the thread, or the bot's chat, in the main window (Open in Mousse), which closes Quick chat here. */
export function openQuickChatInMousse(): void {
  const { threadId, voiceBotId, chatBotId } = quick()
  if (chatBotId) {
    void window.mousse.pill.openBot(chatBotId).catch(report("open the bot's chat in Mousse"))
    usePillStore.getState().setSigns({ replyReady: false })
    if (quick().open) closeQuickChat()
    else if (!threadNeedsPill()) forgetThread()
    else patchToast({ shown: 'hidden' })
    return
  }
  if (voiceBotId) {
    void window.mousse.pill.openBot(voiceBotId).catch(report("open the bot's chat in Mousse"))
    usePillStore.getState().setSigns({ replyReady: false })
    endQuickChatVoice()
    return
  }
  if (!threadId) return
  void window.mousse.pill.openThread(threadId).catch(report('open its thread in Mousse'))
  usePillStore.getState().setSigns({ replyReady: false })
  if (quick().open) closeQuickChat()
  else if (quick().voice) endQuickChatVoice()
  else if (!threadNeedsPill()) forgetThread()
  else patchToast({ shown: 'hidden' })
}

/** × on the toast: it stays closed. The conversation goes on. */
export function dismissQuickChatToast(): void {
  patchToast({ shown: 'dismissed' })
  usePillStore.getState().setSigns({ replyReady: false })
  afterToastChange()
}

/** The toast's time ran out with nobody on it. Clicking back into the composer brings it back. */
export function timeOutQuickChatToast(): void {
  patchToast({ shown: 'hidden' })
  afterToastChange()
}

/** The person has seen the toast (pointer or focus on it): the reply-ready sign goes. */
export function seeQuickChatToast(): void {
  if (usePillStore.getState().signs.replyReady) usePillStore.getState().setSigns({ replyReady: false })
}

/** Focus back in the composer brings back the last toast that timed out. */
export function recallQuickChatToast(): void {
  if (quick().toast?.shown === 'hidden') patchToast({ shown: 'shown' })
}

/** With Quick chat closed and nothing left to show or answer, the pill lets the thread go. */
function afterToastChange(): void {
  const { open, voice, toast } = quick()
  if (!open && !voice && toast?.shown !== 'shown' && !threadNeedsPill()) forgetThread()
}

/** The thread's turn changed. Its end before the latest Send was seen running is an older turn's, and is ignored. */
function onTurnState(turn: TurnState): void {
  if (turn.threadId && turn.threadId === quick().threadId) useQuickChatStore.setState({ turn })
  const { threadId, toast, turnSeen } = quick()
  const open = quick().open || quick().voice
  if (!threadId || turn.threadId !== threadId || !toast || (toast.status !== 'working' && toast.status !== 'paused')) return
  if (turnGoing(turn.phase)) {
    useQuickChatStore.setState({ turnSeen: true, endedTurn: null })
    // A paused run that goes on again (its limit reset, or Resume now in Mousse) is working again.
    if (toast.status === 'paused') patchToast({ status: 'working', pause: undefined })
    return
  }
  // Before the latest Send was seen running (or taken), an end is an older turn's. After it, idle is an end too: a turn
  // can end with only an idle state.
  if (!turnSeen) return
  const endedTurn = quick().endedTurn
  if (endedTurn && endedTurn.turnId === (turn.turnId ?? null)) return
  // A usage limit: the run waits, and is not over. The pill keeps following it and says so, with Open in Mousse.
  if (turn.phase === 'paused') {
    patchToast({ status: 'paused', pause: turn.pause, ...(toast.shown !== 'dismissed' ? { shown: 'shown' as const } : {}) })
    return
  }
  // A message sent while this turn ran is answered next: the toast moves on to it, and keeps working. Its end counts as
  // a new send's does (once its send was taken, a lone idle too); this turn's end told again does not. This turn has
  // ended, so every message the thread has now is this turn's or older: none is the next one's reply. (The ids taken at
  // its send miss this turn's rows when it was sent before they came.)
  const [, next, ...later] = quick().unanswered
  if (next) {
    useQuickChatStore.setState((current) => {
      const before = new Set(current.messages.map((message) => message.id))
      return {
        unanswered: [next, ...later],
        before,
        turnSeen: next.acked,
        endedTurn: { turnId: turn.turnId ?? null },
        toast: current.toast && { ...current.toast, question: next.question, reply: replyOf(current.messages, before), status: 'working', pause: undefined }
      }
    })
    return
  }
  useQuickChatStore.setState({ unanswered: [], endedTurn: { turnId: turn.turnId ?? null } })
  if (turn.phase === 'failed') {
    patchToast({ status: 'error', error: shownError(turn.errorDescriptor?.message || turn.error, 'The reply did not come.'), shown: 'shown' })
  } else {
    patchToast({ status: 'done', ...(!open && toast.shown !== 'dismissed' ? { shown: 'shown' as const } : {}) })
    // The reply came while Quick chat was closed: the bead keeps its unread dot until it is seen.
    if (!open && quick().toast?.reply) usePillStore.getState().setSigns({ replyReady: true })
  }
}

function setMessages(messages: ChatMessage[]): void {
  const { before, toast } = quick()
  const reply = toast ? replyOf(messages, before) : ''
  useQuickChatStore.setState({ messages, ...(toast && reply !== toast.reply ? { toast: { ...toast, reply } } : {}) })
}

function onQuestions(pending: PendingUserQuestions): void {
  const { threadId, toast } = quick()
  if (!threadId || pending.threadId !== threadId) return
  useQuickChatStore.setState({
    toast: { ...(toast ?? { question: '', reply: '', status: 'working' as const }), ask: pending, shown: 'shown' }
  })
}

/** The pill caught up with the service: a question closed meanwhile goes away. */
async function dropClosedQuestion(): Promise<void> {
  const { threadId, toast } = quick()
  const requestId = toast?.ask?.requestId
  if (!threadId || !requestId) return
  const waiting = await window.mousse.orchestrator.pendingQuestions(threadId)
  if (waiting.some((entry) => entry.requestId === requestId) || quick().toast?.ask?.requestId !== requestId) return
  patchToast({ ask: undefined })
  afterToastChange()
}

/**
 * Connects Quick chat: the `quick-chat` action (the global shortcut and `mousse --pill=quick-chat`), the pill's
 * thread's events as main forwards them, and the pill's bot, whose change ends an open Quick chat. Returns a stop
 * function.
 */
export function startQuickChat(): () => void {
  const orchestrator = window.mousse.orchestrator
  const mine = (threadId: string | undefined) => Boolean(threadId) && threadId === quick().threadId
  const stops = [
    window.mousse.pill.onAction((action) => {
      if (action === 'quick-chat') openQuickChat()
    }),
    orchestrator.onThreadMessages((snapshot) => {
      if (!mine(snapshot.threadId)) return
      const messages = (snapshot.messages ?? []) as ChatMessage[]
      setMessages(snapshot.replace ? messages : mergeMessages(quick().messages, messages))
    }),
    orchestrator.onThreadMessage(({ threadId, message }) => {
      if (mine(threadId)) setMessages(upsertMessage(quick().messages, message))
    }),
    orchestrator.onThreadMessageUpdated(({ threadId, message }) => {
      if (mine(threadId)) setMessages(upsertMessage(quick().messages, message))
    }),
    orchestrator.onTurnState(onTurnState),
    orchestrator.onQuestionsPending(onQuestions),
    orchestrator.onQuestionsCleared(({ requestId, threadId }) => {
      if (threadId && !mine(threadId)) return
      if (quick().toast?.ask?.requestId !== requestId) return
      patchToast({ ask: undefined })
      afterToastChange()
    }),
    orchestrator.onOpenQuestionsChanged((change) => {
      if (!change.threadId) void dropClosedQuestion().catch(report('read its open questions again'))
    }),
    // Another bot for the pill (its bot list, Settings, or the bot deleted) ends an open Quick chat; the next one is
    // answered as the new bot.
    usePillStore.subscribe((pill, previous) => {
      if (pill.look.botId === previous.look.botId && pill.bots === previous.bots) return
      const { open, voice, chatBotId } = quick()
      // This computer lost the bot whose chat Quick chat follows: nothing more of it comes, so it is let go.
      if (chatBotId && !pill.elsewhereUnread && !pill.bots.some((bot) => bot.id === chatBotId)) {
        if (open) closeQuickChat()
        forgetThread()
        return
      }
      const botId = quick().voiceBotId ?? quick().botId ?? chatBotId
      if ((!open && !voice) || !quickChatBotChanged(botId, pill)) return
      // A run still going carries on, as when Quick chat is closed by hand.
      if (open) closeQuickChat()
      else endQuickChatVoice()
    })
  ]
  return () => {
    for (const stop of stops) stop()
  }
}
