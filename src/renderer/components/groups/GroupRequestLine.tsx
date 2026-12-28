import { useEffect, useState } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import type { ExactInput, GroupReader, GroupRequest } from '../../../shared/groupPermissions'
import { changePermissions, permissionsChanged } from '../../stores/groupPermissions'
import { useServerAway } from './GroupAudience'
import { because } from './readerWords'
import { abilityWords, CANT_CONFIRM, noticeWords, readAtEnd, refusedWords } from './groupNotices'

type People = Pick<GroupInfo, 'members' | 'bots'>
type Press = 'yes' | 'no' | 'cancel' | 'mine'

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
/** Everyone who would get it, never as a count. Why is said for those nobody chose. */
const names = (receivers: GroupReader[], me: string, bots: People['bots']) =>
  receivers.map((r) => {
    const why = because(r, bots)
    return (r.memberId === me ? 'you' : r.name) + (why && r.memberId !== me ? ` (${why})` : '')
  }).join(', ')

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
  /** What was pressed and never answered: while the request is as it was, only that can be sent again. */
  const [waiting, setWaiting] = useState<{ what: Press; version: number }>()
  const person = (id?: string) => (id === undefined ? undefined : group.members.find((m) => m.memberId === id)?.name)
  const botName = (id?: string) => (id === undefined ? undefined : group.bots.find((b) => b.botId === id)?.name)
  const bot = botName(request.botId) ?? 'This bot'
  const owner = person(request.owner)
  const { notice, confirm, can, requestId } = request
  const { groupId } = request
  const asker = request.askerId === me
  const away = useServerAway()
  const ends = confirm?.expires
  useEffect(() => readAtEnd(groupId, 'requests', ends), [groupId, ends])
  const left = waiting?.version === request.version ? waiting.what : undefined
  const off = (what: Press) => busy || (left !== undefined && left !== what)

  async function act(what: Press, send: () => ReturnType<typeof changePermissions<'groups.requests.cancel' | 'groups.requests.confirm' | 'groups.requests.mine'>>) {
    setBusy(true)
    setProblem('')
    const answer = await send()
    setBusy(false)
    if ('unknown' in answer) {
      setWaiting({ what, version: request.version })
      return setProblem(CANT_CONFIRM)
    }
    // Nothing was sent now. What an earlier press left open stays open.
    if ('refused' in answer && answer.refused === 'not_confirmed') return setProblem(left ? CANT_CONFIRM : refusedWords(answer.refused))
    setWaiting(undefined)
    if ('refused' in answer) setProblem(refusedWords(answer.refused))
    permissionsChanged({ groupId, what: 'requests' })
  }
  const cancel = () => act('cancel', () => changePermissions('groups.requests.cancel', requestId, { groupId, requestId }))
  const decide = (yes: boolean) =>
    act(yes ? 'yes' : 'no', () => changePermissions('groups.requests.confirm', requestId, { groupId, requestId, digest: confirm!.digest, yes }))
  const mine = () => act('mine', () => changePermissions('groups.requests.mine', requestId, { groupId, requestId }))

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
  // A yes is only for a step that is all on screen: what, with which input, by which bot, and who would see it. Somebody
  // may be added while the server is away. A no needs none of that.
  const whole = !!confirm && !away && (!passing || (!!botName(confirm.toBotId) && !!confirm.input.length && !!confirm.receivers.length))
  return (
    <div className="group-request" data-notice={notice} data-card={deciding || undefined}>
      <p role="status">
        {words}
        {confirm?.as === 'resource_owner' && ` ${person(request.askerId) ?? 'A former member'} asked for it.`}
        {!!confirm?.receivers.length && !away && ` These people will see it: ${names(confirm.receivers, me, group.bots)}.`}
        {deciding && !whole && ' Can’t check this step right now.'}
      </p>
      {confirm && <strong className="group-exact-step">{abilityWords(confirm.ability)}</strong>}
      {confirm && <ExactFields input={confirm.input} />}
      <span className="group-request-does">
        {deciding && (
          <>
            <button type="button" className="settings-btn" disabled={off('no')} onClick={() => void decide(false)}>
              {passing ? 'Don’t ask' : 'Reject'}
            </button>
            <button type="button" className="settings-btn ui-btn-primary" disabled={!whole || off('yes')} onClick={() => void decide(true)}>
              {passing ? 'Ask' : confirm.as === 'resource_owner' ? 'Allow Once' : abilityWords(confirm.ability)}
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
          <button type="button" disabled={off('mine')} onClick={() => void mine()}>
            Do this myself
          </button>
        )}
        {/* A step that waits for a yes is ended by its own no. */}
        {can.includes('cancel') && !deciding && (
          <button type="button" disabled={off('cancel')} onClick={() => void cancel()}>
            Cancel
          </button>
        )}
      </span>
      {problem && <p role="alert">{problem}</p>}
    </div>
  )
}
