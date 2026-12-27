import { useState } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import type { ExactInput, GroupReader, GroupRequest } from '../../../shared/groupPermissions'
import { changePermissions, permissionsChanged } from '../../stores/groupPermissions'
import { CANT_CONFIRM, noticeWords, refusedWords } from './groupNotices'

type People = Pick<GroupInfo, 'members' | 'bots'>

/** The fields of one step, exactly as they go out. */
export function ExactFields({ input }: { input: ExactInput }) {
  return (
    <dl className="group-exact">
      {input.map(({ label, value }, i) => (
        <div key={i}>
          <dt>{label}</dt>
          <dd dir="auto">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
const names = (receivers: GroupReader[], me: string) => receivers.map((r) => (r.memberId === me ? 'you' : r.name)).join(', ')

/**
 * Where a request stands, under the message that asked. The service tells it only to those who can read the answer;
 * nobody else sees that there is anything to tell.
 */
export function GroupRequestLine({ request, group, me, onOpen, onAskOwner, onAskPrivately }: {
  request: GroupRequest
  group: People
  me: string
  /** Opens a private conversation, or the place of an action. */
  onOpen(conversationId: string): void
  /** Writes to the bot's owner, as a person. */
  onAskOwner?(memberId: string): void
  onAskPrivately?(botId: string): void
}) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const person = (id?: string) => (id === undefined ? undefined : group.members.find((m) => m.memberId === id)?.name)
  const botName = (id?: string) => (id === undefined ? undefined : group.bots.find((b) => b.botId === id)?.name)
  const bot = botName(request.botId) ?? 'This bot'
  const owner = person(request.owner)
  const { notice, confirm, can, requestId } = request
  const { groupId } = request
  const asker = request.askerId === me

  async function act(send: () => ReturnType<typeof changePermissions<'groups.requests.cancel' | 'groups.requests.confirm' | 'groups.requests.mine'>>) {
    setBusy(true)
    setProblem('')
    const answer = await send()
    setBusy(false)
    if ('unknown' in answer) return setProblem(CANT_CONFIRM)
    if ('refused' in answer) setProblem(refusedWords(answer.refused))
    permissionsChanged({ groupId, what: 'requests' })
  }
  const cancel = () => act(() => changePermissions('groups.requests.cancel', requestId, { groupId, requestId }))
  const decide = (yes: boolean) =>
    act(() => changePermissions('groups.requests.confirm', requestId, { groupId, requestId, digest: confirm!.digest, yes }))
  const mine = () => act(() => changePermissions('groups.requests.mine', requestId, { groupId, requestId }))

  const words = notice
    ? noticeWords(notice, { bot, owner, toBot: botName(confirm?.toBotId) })
    : request.state === 'working'
      ? `${bot} is working on it.`
      : request.state === 'waiting'
        ? `Waiting for ${bot}.`
        : request.state === 'cancelled'
          ? 'Cancelled.'
          : ''
  if (!words) return null
  const canAskOwner = asker && !!request.owner && request.owner !== me && !!onAskOwner && (notice === 'refused' || notice === 'no_answer' || notice === 'too_many')
  const passing = notice === 'confirm_passing_on'
  const deciding = !!confirm && can.includes('confirm')
  return (
    <div className="group-request" data-notice={notice} data-card={deciding || undefined}>
      <p role="status">
        {words}
        {passing && confirm && ` These people will see it: ${names(confirm.receivers, me)}.`}
      </p>
      {confirm && <ExactFields input={confirm.input} />}
      <span className="group-request-does">
        {deciding && (
          <>
            <button type="button" className="settings-btn" disabled={busy} onClick={() => void decide(false)}>
              {passing ? 'Don’t ask' : 'Reject'}
            </button>
            <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={() => void decide(true)}>
              {passing ? 'Ask' : confirm.as === 'resource_owner' ? 'Allow Once' : confirm.ability}
            </button>
          </>
        )}
        {request.opens && (
          <button type="button" onClick={() => onOpen(request.opens!)}>
            Open
          </button>
        )}
        {can.includes('ask_privately') && onAskPrivately && (
          <button type="button" onClick={() => onAskPrivately(request.botId)}>
            Ask in a new private conversation
          </button>
        )}
        {canAskOwner && (
          <button type="button" onClick={() => onAskOwner!(request.owner!)}>
            Ask {owner ?? 'its owner'}
          </button>
        )}
        {can.includes('do_this_myself') && (
          <button type="button" disabled={busy} onClick={() => void mine()}>
            Do this myself
          </button>
        )}
        {/* A step that waits for a yes is ended by its own no. */}
        {can.includes('cancel') && !deciding && (
          <button type="button" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </button>
        )}
      </span>
      {problem && <p role="alert">{problem}</p>}
    </div>
  )
}
