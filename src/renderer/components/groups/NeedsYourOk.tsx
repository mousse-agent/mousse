import type { GroupSummary } from '../../../shared/groups'
import { ShieldCheck } from '../../lib/icons'
import { useApprovals, useFromPhone } from '../../stores/groupPermissions'
import { openBotSheet } from './GroupBotSheet'
import { useChatsStore } from '../../stores/chatsStore'

/**
 * What waits for this person as the owner of a bot, whichever Group is open. It names the Group and never the message:
 * the card itself is in its place in the conversation.
 */
export function NeedsYourOk({ groups }: { groups: readonly GroupSummary[] }) {
  const { cards, agreements } = useApprovals()
  const fromPhone = useFromPhone()
  const open = useChatsStore((s) => s.openGroup)
  const openPlace = useChatsStore((s) => s.openGroupPlace)
  const name = (groupId: string) => groups.find((g) => g.groupId === groupId)?.name
  const waiting = cards.filter((c) => c.state === 'open' || c.state === 'nothing' || c.state === 'void')
  if (!waiting.length && !agreements.length && !fromPhone.length) return null
  return (
    <section className="group-needs-ok" aria-label="Needs your OK">
      {waiting.map((c) => (
        <button
          key={c.approvalId}
          type="button"
          className="group-link"
          onClick={() => void openPlace(c)}
        >
          <ShieldCheck size={14} />
          <span>{c.botName ?? 'Your bot'} {c.state === 'nothing' ? 'has no answer to offer' : 'needs your OK'}</span>
          <span className="group-off">{name(c.groupId)}</span>
        </button>
      ))}
      {agreements.map((a) => (
        <button
          key={a.agreementId}
          type="button"
          className="group-link"
          onClick={() => void Promise.resolve(open(a.groupId)).then(() => openBotSheet({ groupId: a.groupId, botId: a.botId, page: 'use' }))}
        >
          <ShieldCheck size={14} />
          <span>{a.kind === 'joined_role' ? 'Somebody joined a role' : 'A new Group owner'}</span>
          <span className="group-off">{name(a.groupId)}</span>
        </button>
      ))}
      {fromPhone.map((r) => (
        <button
          key={r.reviewId}
          type="button"
          className="group-link"
          onClick={() => void Promise.resolve(open(r.groupId)).then(() => openBotSheet({ groupId: r.groupId, reviewId: r.reviewId }))}
        >
          <ShieldCheck size={14} />
          <span>Add {r.botName}?</span>
          <span className="group-off">{name(r.groupId)}</span>
        </button>
      ))}
    </section>
  )
}
