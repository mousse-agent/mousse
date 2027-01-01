import { useLayoutEffect, useMemo, useRef, useEffect, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { groupList, isInList, MAIN_LIST, type GroupCopy } from '../../../shared/groupCopy'
import { groupLine } from '../../../shared/groupWords'
import { replyOpening } from '../../lib/composerReply'
import { MoreHorizontal, Pencil, Trash2 } from '../../lib/icons'
import type { Editing, SeenMessage } from '../../stores/groupChanges'
import type { Outgoing } from '../../stores/groupOutbox'
import { openReplies } from '../../stores/groupReplies'
import type { ProfileChat } from '../../stores/profileGroups'
import type { GroupView } from '../../stores/groupsStore'
import { SendingIcon } from '../bots/BotBubbleParts'
import { MenuButton, type MenuItem } from '../changes/MenuButton'
import { ComposerNotice } from '../ComposerNotice'
import { answerItems, type RowAnswers } from './ChosenAnswer'
import { GroupChatComposer, isTransferControlMessage, type GroupDisplayMessage } from './GroupConversation'
import { draftText, type GroupEdit } from './groupMentions'

/** What a person may do with a message beyond answering it. */
export type RowChanges = {
  may(message: GroupDisplayMessage): { edit: boolean; remove: boolean }
  edit(messageId: string): void
  /** `row`: the keyboard goes on from there. */
  remove(message: GroupDisplayMessage, row: HTMLElement | null): void
  /** The box in place of its words, while they are being changed. `newer`: under them, as the person did not write them. */
  editor(message: GroupDisplayMessage): { box: ReactNode; newer: boolean } | undefined
  /** Puts back what a removed message said, where this window still has it. */
  writeAgain(messageId: string): (() => void) | undefined
}

/** Edits and removals in a list of messages: `rows` for its messages, `notices` for its box, and `editLast` for Up in it. */
export function useMessageChanges(chat: ProfileChat, view: GroupView, copy: GroupCopy | undefined, list = MAIN_LIST) {
  const { changes } = chat
  const { editing, removed } = useStore(changes.store)
  const { group } = view
  const { myMemberId: me, role } = group
  const messages = copy?.messages
  // A change that came back brings its words, and this is where they show.
  useLayoutEffect(() => changes.fill(view), [changes, view, editing])
  const rows = useMemo((): RowChanges => ({
    may: ({ memberId, botId }) => ({ edit: memberId === me && !botId, remove: memberId === me || role !== 'member' }),
    edit(messageId) {
      const message = messages?.get(messageId)
      if (message) changes.edit(view, message)
    },
    remove({ messageId, memberId, botId }, row) {
      const log = row?.parentElement
      const next = [row?.nextElementSibling, row?.previousElementSibling].find((one) => one?.classList.contains('group-row'))
      void changes.remove(view, messageId, memberId === me && !botId)
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return
        const left = log?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) ?? (next?.isConnected ? next : undefined)
        if (left instanceof HTMLElement) left.focus({ preventScroll: true })
      })
    },
    editor(message) {
      const open = editing.get(message.messageId)
      return open && { newer: open.why === 'changed', box: <MessageEditor chat={chat} view={view} message={message as SeenMessage} editing={open} /> }
    },
    writeAgain: (messageId) =>
      removed.has(messageId)
        ? () => {
            const parentId = removed.get(messageId)?.words.parentId
            changes.writeAgain(view, messageId)
            lead(view, parentId, list)
          }
        : undefined
  }), [chat, changes, view, me, role, messages, editing, removed, list])
  const { groupId } = group
  const { channelId } = view.channel
  // Only the channel's own box says it: the replies may not be open.
  const lost = list === MAIN_LIST && copy
    ? [...editing].filter(([messageId, one]) => one.groupId === groupId && one.channelId === channelId && !stands(copy, messageId))
    : []
  return {
    rows,
    notices: lost.map(([messageId, one]) => <LostEdit key={messageId} chat={chat} view={view} messageId={messageId} editing={one} />),
    editLast(outgoing: readonly Outgoing[] | undefined) {
      // One on its way can't be changed yet, and the one before it is not meant.
      if (!copy || outgoing?.some((one) => one.state !== 'failed')) return
      const last = groupList(copy, list).filter((m) => m.memberId === me && !m.botId && !m.removed && !isTransferControlMessage(m.text)).at(-1)
      // The press itself would move the caret of the box that opens.
      if (last) setTimeout(() => changes.edit(view, last))
    }
  }
}

/** Whether a message is among those read, in a list that shows it. */
function stands(copy: GroupCopy, messageId: string): boolean {
  const message = copy.messages.get(messageId)
  if (!message || message.removed) return false
  // With the replies closed, theirs are not looked for.
  return isInList(message, MAIN_LIST) ? groupList(copy).includes(message) : true
}
/** The keyboard goes to the box that got the words, once it is there. */
function lead({ group, channel }: GroupView, parentId: string | undefined, from: string) {
  if (parentId && from === MAIN_LIST) return openReplies({ groupId: group.groupId, channelId: channel.channelId, messageId: parentId })
  requestAnimationFrame(() => {
    const field = document.querySelector<HTMLTextAreaElement>(from === MAIN_LIST ? '.group-conversation:not(.group-replies-panel *) > .group-input-area textarea' : '.group-replies-panel .group-conversation > .group-input-area textarea')
    field?.focus()
    field?.setSelectionRange(field.value.length, field.value.length)
  })
}

/** The other things to do with a message, behind one button of its row. */
export function RowMenu({ message, changes, answers, row }: { message: GroupDisplayMessage; changes: RowChanges; answers?: RowAnswers; row(): HTMLElement | null }) {
  const may = changes.may(message)
  const items: MenuItem[] = [
    ...answerItems(message, answers),
    ...(may.edit ? [{ label: 'Edit', icon: Pencil, hint: 'E', onSelect: () => changes.edit(message.messageId) }] : []),
    ...(may.remove ? [{ label: 'Delete for everyone', icon: Trash2, danger: true, onSelect: () => changes.remove(message, row()) }] : [])
  ]
  if (!items.length) return null
  return (
    <MenuButton label="More" items={items} className="group-row-more" compact returnFocus>
      <MoreHorizontal size={14} />
    </MenuButton>
  )
}

/** Where a message was removed: for who removed their own, and where others replied. */
export function RemovedRow({ rowKey, message, me, onWriteAgain, branches }: { rowKey: string; message: GroupDisplayMessage & { waits?: true }; me: string; onWriteAgain?: () => void; branches?: ReactNode }) {
  const words = removedWords(message, me)
  return (
    <article className="chat-participant-message group-row group-removed-row" data-message-id={message.messageId} data-row={rowKey} tabIndex={-1} aria-label={words}>
      <div className="group-row-side" title={message.waits && NOT_YET}>{message.waits ? <SendingIcon label={NOT_YET} /> : <Trash2 size={13} aria-hidden />}</div>
      <div className="group-row-body">
        <p className="group-removed">
          <span>{words}</span>
          {onWriteAgain && <button type="button" onClick={onWriteAgain}>Write it again</button>}
        </p>
        {branches && <div className="group-branches-off">{branches}</div>}
      </div>
    </article>
  )
}
const NOT_YET = 'Others can still see it'
const removedWords = ({ memberId, botId, removed }: GroupDisplayMessage, me: string) =>
  memberId === me && !botId && removed?.by === me ? 'You removed a message' : 'Message removed'

/** After words that were changed. */
export function EditedMark({ at }: { at: number }) {
  return <span className="group-edited" title={'Edited ' + new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}>(edited)</span>
}

const WHY: Record<string, string> = {
  update_required: 'Update Mousse to change messages in this Group.',
  access_denied: 'You can’t change this message any more.'
}

/** The words of a message in a box of their own, where they stood. Enter saves them and Escape leaves them as they were. */
function MessageEditor({ chat, view, message, editing }: { chat: ProfileChat; view: GroupView; message: SeenMessage; editing: Editing }) {
  const { changes } = chat
  const { messageId, version, waits } = message
  const node = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const [from] = useState(() => document.activeElement)
  const box = useMemo(() => {
    const place = changes.editBox(messageId)
    return {
      store: chat.store,
      key: (v: GroupView) => chat.privateKey(v, place),
      edit: (v: GroupView, text: string, edit?: GroupEdit) => chat.edit(v, text, edit, place),
      send: (v: GroupView) => changes.save(v, messageId)
    }
  }, [chat, changes, messageId])
  const { asked } = editing
  useLayoutEffect(() => {
    if (!asked) return
    const field = area.current?.querySelector('textarea')
    node.current!.closest('.group-row')?.scrollIntoView?.({ block: 'nearest' })
    field?.focus({ preventScroll: true })
    field?.setSelectionRange(field.value.length, field.value.length)
  }, [asked])
  // Closed from within, the keyboard goes back to where it was.
  useLayoutEffect(() => {
    const editor = node.current!
    const row = editor.closest<HTMLElement>('.group-row')
    return () => {
      if (!editor.contains(document.activeElement)) return
      const back = from instanceof HTMLElement && from !== document.body && from.isConnected && !row?.contains(from) ? from : row
      back?.focus({ preventScroll: true })
    }
  }, [from])
  useEffect(() => {
    if (!waits) changes.saw(messageId, version)
  }, [changes, messageId, version, waits])
  const { why } = editing
  return (
    <div
      ref={node}
      className="group-row-editor"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        changes.cancel(view, messageId)
      }}
    >
      <GroupChatComposer
        chat={box}
        view={view}
        composerArea={area}
        disabled={false}
        label="Edit message"
        changing={message}
        notices={why && (
          <ComposerNotice
            tone="warning"
            wrap
            title={why === 'changed' ? 'The message was changed meanwhile. Save puts your words in place of these.' : (WHY[why] ?? 'This change was not saved. Try again in a moment.')}
          />
        )}
        actions={<button type="button" className="settings-btn" onClick={() => changes.cancel(view, messageId)}>Cancel</button>}
      />
    </div>
  )
}

/** Why the words of a box have no message to stand in, and the same for a narrow window. */
const lostWhy = (why: string | undefined): [string, string] =>
  why === 'changed' ? ['Your change to a message was not saved.', 'Change not saved']
  : why === 'expired' ? ['The message you were changing is no longer kept.', 'Message no longer kept']
  : ['The message you were changing was removed.', 'Message removed']
/** Over the box of the channel: words that were to change a message which is not there any more. */
function LostEdit({ chat, view, messageId, editing }: { chat: ProfileChat; view: GroupView; messageId: string; editing: Editing }) {
  const { changes } = chat
  const words = useStore(chat.store, (s) => draftText(s.drafts.get(changes.boxOf(view, messageId)) ?? ''))
  const [title, shortTitle] = lostWhy(editing.why)
  return (
    <ComposerNotice
      tone="warning"
      title={title}
      shortTitle={shortTitle}
      detail={replyOpening(groupLine(words))}
      actions={[
        { label: 'Write it again', primary: true, onClick: () => {
          changes.moveOn(view, messageId)
          lead(view, editing.words.parentId, MAIN_LIST)
        } },
        { label: 'Discard', onClick: () => changes.cancel(view, messageId) }
      ]}
    />
  )
}
