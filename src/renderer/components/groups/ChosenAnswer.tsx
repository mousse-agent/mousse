import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import type { GroupCopy } from '../../../shared/groupCopy'
import type { GroupMessage } from '../../../shared/groupMessages'
import type { GroupInfo } from '../../../shared/groups'
import { groupLine } from '../../../shared/groupWords'
import { Check, Clock, Trash2, Undo2 } from '../../lib/icons'
import { questionOf, type Missed } from '../../stores/groupChanges'
import type { GroupFiles } from '../../stores/groupFiles'
import { openReplies } from '../../stores/groupReplies'
import type { ProfileChat } from '../../stores/profileGroups'
import type { GroupView } from '../../stores/groupsStore'
import { SendingIcon } from '../bots/BotBubbleParts'
import type { MenuItem } from '../changes/MenuButton'
import { ownWords, showMessageIn, type GroupDisplayMessage } from './GroupConversation'
import { senderName } from './GroupFaces'
import { GroupMessageFiles } from './GroupMessageFiles'
import { GroupMessageText } from './GroupMessageText'
import '../../styles/group-answers.css'

type People = Pick<GroupInfo, 'myMemberId' | 'members' | 'bots'>
type Messages = ReadonlyMap<string, GroupMessage>

/** The answers people chose, for the rows of a list of messages. Without `actions` they are only shown. */
export type RowAnswers = {
  /** The answers stand in this list themselves, so their question only names them. */
  brief?: true
  /** What became of this message as an answer to another one. */
  at(message: GroupDisplayMessage): { by?: string; state?: 'chosen' | 'changed' | Missed['why'] } | undefined
  actions?: {
    /** Whether this person may choose this message: they asked, and it is not the answer yet. */
    mayChoose(message: GroupDisplayMessage): boolean
    choose(message: GroupDisplayMessage): void
    /** Lets go of the answer of this question, or of the one that this message is. Undefined where there is nothing to take back. */
    takeBack(message: GroupDisplayMessage): (() => void) | undefined
    /** Leads to the reply that was chosen. */
    show(reply: GroupMessage): void
  }
}

/** The question a message answers, and what is said of the message there. */
function answerTo(messages: Messages | undefined, message: GroupDisplayMessage) {
  const question = messages?.get(questionOf(message) ?? '')
  const answer = question?.answer?.message?.messageId === message.messageId ? question.answer : undefined
  return { question, answer }
}
const stateAt = (messages: Messages | undefined, missed?: ReadonlyMap<string, Missed>): RowAnswers['at'] => (message) => {
  const { answer } = answerTo(messages, message)
  if (answer?.state === 'chosen') return { by: answer.by, state: 'chosen' }
  const why = missed?.get(message.messageId)?.why
  return why ? { state: why } : answer?.state === 'changed' ? { by: answer.by, state: 'changed' } : undefined
}
/** Those of a channel that is only looked at. */
export const shownAnswers = (messages: Messages | undefined): RowAnswers => ({ at: stateAt(messages) })

/** The answers of a channel, and choosing them. */
export function useAnswers(chat: ProfileChat, view: GroupView, copy: GroupCopy | undefined, brief?: true): RowAnswers {
  const { changes } = chat
  const { groupId, myMemberId: me } = view.group
  const { channelId } = view.channel
  const messages = copy?.messages
  const missed = useStore(changes.store, (s) => s.missed)
  return useMemo(() => {
    const mine = (question: GroupMessage | undefined) => !!question && question.memberId === me && !question.botId && !question.removed
    return {
      brief,
      at: stateAt(messages, missed),
      actions: {
        mayChoose(message) {
          const { question, answer } = answerTo(messages, message)
          return mine(question) && !message.waits && answer?.state !== 'chosen'
        },
        choose(message) {
          const { question } = answerTo(messages, message)
          if (question) changes.choose(view, question.messageId, { messageId: message.messageId, version: message.version! })
        },
        takeBack(message) {
          const { question, answer } = answerTo(messages, message)
          const of = answer ? question : message.answer && message.answer.state !== 'none' ? messages?.get(message.messageId) : undefined
          return mine(of) ? () => changes.choose(view, of!.messageId, null) : undefined
        },
        show({ messageId, parentId }) {
          if (parentId) return openReplies({ groupId, channelId, messageId: parentId, reply: messageId })
          // A bot's answer stands among the channel's messages, which the replies may cover.
          const workspace = document.querySelector('.group-workspace')
          if (workspace?.hasAttribute('data-covered')) openReplies(undefined)
          showMessageIn(workspace?.querySelector<HTMLElement>(':scope > .group-conversation [role="log"]'), messageId)
        }
      }
    }
  }, [changes, view, groupId, channelId, me, messages, missed, brief])
}
/** What a refused choice said at its reply goes with the channel. */
export function useAnswersLeft({ changes }: ProfileChat, { group: { groupId }, channel: { channelId } }: GroupView) {
  useEffect(() => () => changes.left(), [changes, groupId, channelId])
}

const MOST_FILES = 6
/** Under a question: the reply that was chosen, in its own words and with its files, or in one line. */
export function ChosenAnswer({ message, group, files, at, answers: { actions, brief }, onSize }: {
  message: GroupDisplayMessage
  group: People
  files?: GroupFiles
  at: { groupId: string; channelId: string }
  answers: RowAnswers
  onSize(): void
}) {
  const { answer } = message
  const reply = answer?.message
  const which = answer && answer.state !== 'none' ? answer.state + (reply?.messageId ?? '') : undefined
  // One that is chosen while the question is on screen comes in. What it opened with is simply there.
  const [first] = useState(which)
  if (!answer || which === undefined) return null
  const nameOf = (memberId: string | undefined) => (memberId === group.myMemberId ? 'you' : senderName({ memberId: memberId ?? '' }, group))
  const by = nameOf(answer.by)
  const writer = reply && (reply.botId ? senderName(reply, group) : nameOf(reply.memberId))
  const show = reply && actions && (() => actions.show(reply))
  const frame = { 'data-state': answer.state, 'data-comes': which === first ? undefined : '' }
  if (answer.state === 'removed')
    return (
      <div key={which} className="group-answer" {...frame} role="group" aria-label="Answer">
        <Trash2 size={13} aria-hidden="true" />
        <p>The answer was removed</p>
      </div>
    )
  // The words lead there too, for a mouse. A link in them, and words being selected, are left alone.
  const onClick = show && ((event: MouseEvent<HTMLElement>) => {
    if (!(event.target as Element).closest('a, button') && window.getSelection()?.isCollapsed !== false) show()
  })
  if (answer.state === 'changed')
    return (
      <div key={which} className="group-answer" {...frame} role="group" aria-label="Answer changed" onClick={onClick}>
        <span className="group-answer-mark"><Clock size={12} aria-hidden="true" /></span>
        <div>
          <strong>Answer changed</strong>
          <Leads to={show}>{sentence(`${by} chose ${writer === 'you' ? 'your' : `${writer ?? 'somebody'}’s`} earlier version`)}</Leads>
        </div>
      </div>
    )
  const whose = sentence(!writer ? `Chosen by ${by}` : writer === by && !reply.botId ? writer : `${writer}, chosen by ${by}`)
  if (brief) {
    const words = reply && groupLine(ownWords(reply))
    return (
      <button key={which} type="button" className="group-answer" data-brief="" {...frame} title="Go to the answer" aria-label={`Answer: ${words ? words + ', ' : ''}${whose}`} disabled={!show} onClick={show}>
        <span className="group-answer-mark"><Check size={11} strokeWidth={2.6} aria-hidden="true" /></span>
        {words && <span dir="auto">{words}</span>}
        <small>{whose}</small>
        {answer.waits && <SendingIcon />}
      </button>
    )
  }
  const text = reply && reply.text.trim() && !reply.fallback ? ownWords({ ...reply, files: undefined }) : ''
  const left = (reply?.files?.length ?? 0) - MOST_FILES
  return (
    <div key={which} className="group-answer" {...frame} role="group" aria-label="Answer" onClick={onClick}>
      <span className="group-answer-mark"><Check size={13} strokeWidth={2.4} aria-hidden="true" /></span>
      <div>
        {text && (
          <Short of={text} onSize={onSize}>
            <GroupMessageText text={text} by={reply!.botId ? 'bot' : reply!.memberId === group.myMemberId ? 'me' : 'person'} named={reply} group={group} />
          </Short>
        )}
        {files && reply?.files && <GroupMessageFiles files={reply.files.slice(0, MOST_FILES)} source={files} at={{ ...at, messageId: reply.messageId }} onSize={onSize} />}
        <Leads to={show}>
          {whose}
          {left > 0 && ` · ${left} more ${left === 1 ? 'file' : 'files'}`}
        </Leads>
        {answer.waits && <SendingIcon />}
      </div>
    </div>
  )
}
const sentence = (words: string) => (words.startsWith('you') ? 'You' + words.slice(3) : words)

/** Whose answer it is, which leads to it. */
function Leads({ to, children }: { to?: () => void; children: ReactNode }) {
  return to ? <button type="button" className="group-answer-by" title="Go to the answer" onClick={to}>{children}</button> : <span className="group-answer-by">{children}</span>
}

const LINES = 6
/** A few more lines than those are not worth a button. */
const SPARE = 2
/** Bold words take more room. So what is bold never depends on the room it takes, or the two would change each other in turn. */
const isBrief = (text: string) => text.length <= 300 && text.split('\n').length <= LINES
/** The beginning of something long, and all of it when asked for. */
function Short({ of, children, onSize }: { of: string; children: ReactNode; onSize(): void }) {
  const box = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const node = box.current!
    const measure = () => setLong(node.scrollHeight > parseFloat(getComputedStyle(node).lineHeight) * (LINES + SPARE))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const sizes = new ResizeObserver(measure)
    sizes.observe(node)
    return () => sizes.disconnect()
  }, [of])
  const latest = useRef(onSize)
  latest.current = onSize
  useLayoutEffect(() => latest.current(), [long, open])
  return (
    <>
      <div ref={box} className="group-message-text group-answer-words" dir="auto" data-bold={isBrief(of) || undefined} data-short={(long && !open) || undefined}>{children}</div>
      {long && <button type="button" className="group-answer-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show more'}</button>}
    </>
  )
}

const SAYS = {
  changed: (by: string) => `Changed since ${by} chose it`,
  edited: () => 'Changed before you chose it',
  other: () => 'You chose another answer on another device'
}
/** At a reply: that it is the answer, or why it is not. */
export function AnswerMark({ message, answers: { at, actions }, group, focusRow }: { message: GroupDisplayMessage; answers: RowAnswers; group: People; focusRow(): void }) {
  const { state, by } = at(message) ?? {}
  const [first] = useState(state)
  if (!state) return null
  const name = by === group.myMemberId ? 'you' : senderName({ memberId: by ?? '' }, group)
  return (
    <p key={state} className="group-is-answer" data-state={state} data-comes={state === first ? undefined : ''}>
      {state === 'chosen' ? <Check size={14} aria-hidden="true" /> : <Clock size={13} aria-hidden="true" />}
      <span>{state === 'chosen' ? `Chosen by ${name}` : SAYS[state](name)}</span>
      {state !== 'chosen' && actions?.mayChoose(message) && (
        <button type="button" className="settings-btn" onClick={() => (focusRow(), actions.choose(message))}>Use this answer</button>
      )}
    </p>
  )
}

/** Among what can be done with a reply, for who asked. Where the row itself offers it, it is not here too. */
export function UseThisAnswer({ message, answers: { at, actions }, focusRow }: { message: GroupDisplayMessage; answers: RowAnswers; focusRow(): void }) {
  if (!actions?.mayChoose(message) || at(message)) return null
  const choose = (event: MouseEvent) => {
    // The answer takes room over the replies, so the second click of two can land on another one.
    if (event.detail > 1) return
    // This button goes, and the keyboard stays at the message.
    focusRow()
    actions.choose(message)
  }
  return (
    <button type="button" className="group-use-answer" onClick={choose}>
      <Check size={14} aria-hidden="true" />
      Use this answer
    </button>
  )
}

export function answerItems(message: GroupDisplayMessage, answers: RowAnswers | undefined): MenuItem[] {
  const takeBack = answers?.actions?.takeBack(message)
  return takeBack ? [{ label: 'Take the answer back', icon: Undo2, onSelect: takeBack }] : []
}

/** What a row says of its answer to who does not see it. */
export function answerWords({ answer, question }: GroupDisplayMessage, group: People): string | undefined {
  if (question?.changed) return 'answered before the question was edited'
  if (answer?.state === 'changed') return 'answer changed'
  return answer?.state === 'chosen' && answer.message ? `answer from ${senderName(answer.message, group)}: ${groupLine(ownWords(answer.message))}` : undefined
}
