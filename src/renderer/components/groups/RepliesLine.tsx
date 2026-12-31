import type { GroupMessage, GroupReplies } from '../../../shared/groupMessages'
import { ChevronRight, Reply } from '../../lib/icons'
import type { Outgoing } from '../../stores/groupOutbox'
import { GroupFaces, senderName, type GroupPeople } from './GroupFaces'

export const countReplies = (count: number) => (count === 1 ? '1 reply' : `${count.toLocaleString()} replies`)

/** Under a message: who replied, how many replies there are and how many of them are new. My own count from the moment they are sent. */
export function RepliesLine({ replies, outgoing, group, open, onOpen }: {
  replies?: GroupReplies
  /** My replies that the count of the server does not have yet. */
  outgoing: readonly Outgoing[]
  group: GroupPeople & { myMemberId: string }
  open: boolean
  onOpen(): void
}) {
  const failed = outgoing.filter((m) => m.state === 'failed').length
  const sending = outgoing.filter((m) => m.state === 'queued' || (m.state === 'sent' && BigInt(m.sequence!) > BigInt(replies?.lastSequence ?? '0'))).length
  const count = (replies?.count ?? 0) + sending
  if (!count && !failed) return null
  const writers = [...(sending ? [{ memberId: group.myMemberId }] : []), ...(replies?.writers ?? [])]
  const last = replies && new Date(replies.lastAt)
  return (
    <button
      type="button"
      className="group-replies-line"
      data-replies-action
      aria-expanded={open}
      // Beside the line: over it stand the words of the message.
      data-tooltip-placement="outside"
      title={last && `Last reply ${last.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`}
      onClick={onOpen}
    >
      {/* The newest is last, as the replies are. */}
      <GroupFaces of={writers.slice(0, 3).reverse()} group={group} more={false} />
      {count > 0 && <span className="group-replies-number">{countReplies(count)}</span>}
      {!!replies?.unread && <strong>{replies.unread} new</strong>}
      {failed > 0 && <span className="group-replies-failed">{failed === 1 ? '1 not sent' : `${failed} not sent`}</span>}
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  )
}

/** Over a reply that stands in the channel too: what it replies to, which opens the replies. */
export function ReplyTo({ parent, words, group, onOpen }: { parent?: Pick<GroupMessage, 'memberId' | 'botId' | 'removed'>; words: string; group: GroupPeople; onOpen(): void }) {
  return (
    <button type="button" className="group-reply-to" title="Open the replies" onClick={onOpen}>
      <Reply size={13} aria-label="In reply to" role="img" />
      {!parent ? <span>An older message that is no longer kept</span> : parent.removed ? <span>A removed message</span> : (
        <>
          <strong>{senderName(parent, group)}</strong>
          <span dir="auto">{words}</span>
        </>
      )}
    </button>
  )
}

/** Between a message and its replies. */
export function RepliesDivider({ count }: { count: number }) {
  return count ? (
    <div className="group-replies-divider" role="separator" aria-label={countReplies(count)}>
      <span>{countReplies(count)}</span>
    </div>
  ) : null
}

/** Before the first message that was not read when the list was opened. */
export function NewLine({ count }: { count: number }) {
  return (
    <div className="group-new-line" role="separator" aria-label={`${count} new`}>
      <span>{count} new</span>
    </div>
  )
}
