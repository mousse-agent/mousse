import type { GroupSummary } from '../../../shared/groups'
import { ShieldCheck } from '../../lib/icons'
import { useApprovals } from '../../stores/groupPermissions'
import { openPrivate } from '../../stores/privateConversations'
import { openBotSheet } from './GroupBotSheet'
import { useChatsStore } from '../../stores/chatsStore'

/**
 * What waits for this person as the owner of a bot, whichever Group is open. It names the Group and never the message:
 * the card itself is in its place in the conversation.
 */
export function NeedsYourOk({ groups }: { groups: readonly GroupSummary[] }) {
  const { cards, agreements } = useApprovals()
  const open = useChatsStore((s) => s.openGroup)
  const name = (groupId: string) => groups.find((g) => g.groupId === groupId)?.name
  const waiting = cards.filter((c) => c.state === 'open' || c.state === 'nothing' || c.state === 'void')
  if (!waiting.length && !agreements.length) return null
  return (
    <section className="group-needs-ok" aria-label="Needs your OK">
      {waiting.map((c) => (
        <button
          key={c.approvalId}
          type="button"
          className="group-link"
          onClick={() =>
            void Promise.resolve(open(c.groupId, c.channelId)).then(() => {
              if (c.conversationId !== undefined) openPrivate({ groupId: c.groupId, channelId: c.channelId, conversationId: c.conversationId })
            })
          }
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
          onClick={() => void Promise.resolve(open(a.groupId)).then(() => openBotSheet({ groupId: a.groupId, botId: a.botId }))}
        >
          <ShieldCheck size={14} />
          <span>{a.kind === 'joined_role' ? 'Somebody joined a role' : 'A new Group owner'}</span>
          <span className="group-off">{name(a.groupId)}</span>
        </button>
      ))}
    </section>
  )
}
