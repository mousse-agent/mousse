import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AbilityRight, GroupPermissionCalls, GroupRole, PhoneBotReview, PhoneBotState, RightHolder } from '../../../shared/groupPermissions'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import { Eye, Lock, Smartphone } from '../../lib/icons'
import { isRefusal, permissionCall, permissionsChanged, useGroupPermissions, useGroupRead } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { DelayedLoader } from '../ui/DelayedLoader'
import { BotFace } from '../bots/face/BotFace'
import { parseWireBotLook } from './groupBotLooks'
import { openBotSheet, privateAnswerNotice, Question, SheetFrame, useBotSheet } from './GroupBotSheet'
import { GroupFact } from './GroupPane'
import { sameNames } from './sameNames'

type Input = PhoneBotReview['input']
type Template = GroupPermissionCalls['groups.personal.list'][1]['template']

const only = (value: object, ...keys: string[]) => Object.keys(value).every((key) => keys.includes(key))
const once = (ids: string[]) => new Set(ids).size === ids.length
/** Letters that change how the ones around them are drawn, or are not drawn at all, so the words read as something else. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u
const plain = (words: string) => !HIDDEN.test(words)
/** Those that work through a tool set up for Group work: each one is a yes to that tool as it is now. */
const CALENDARS = new Set(['free_busy', 'create_event'])

/**
 * Whether the sheet below says everything that this would do. A field it doesn't know, a name it has no words for, or a
 * choice that could be meant in two ways is not guessed at: there is no yes to it.
 */
function canShow({ input, skills }: PhoneBotReview, template: Template, roles: GroupRole[], { members }: GroupView['group']): boolean {
  const people = new Set(members.map((m) => m.memberId))
  const holders = (to: RightHolder[]) =>
    once(to.map((h) => JSON.stringify(h))) &&
    (to.length < 2 || to.every((h) => h.kind !== 'everyone')) &&
    to.every((h) => {
      if (h.kind === 'everyone') return only(h, 'kind')
      if (h.kind === 'person') return only(h, 'kind', 'memberId') && people.has(h.memberId)
      const role = h.kind === 'role' && only(h, 'kind', 'roleId') && roles.find((r) => r.roleId === h.roleId)
      return !!role && role.memberIds.every((id) => people.has(id))
    })
  return (
    only(input, 'groupId', 'channelId', 'mousseBotId', 'snapshotId', 'about', 'skills', 'abilities', 'privateAnswers') &&
    people.has(template.groupOwner) &&
    plain(input.about) &&
    once(input.skills) && input.skills.length === skills.length &&
    input.skills.every((id) => template.skills.some((s) => s.id === id) && skills.some((s) => s.id === id && !!s.version && plain(s.name) && plain(s.text))) &&
    (input.privateAnswers === undefined || (template.privateAnswers !== undefined && holders(input.privateAnswers))) &&
    once(input.abilities.map((a) => a.abilityId)) &&
    input.abilities.every((chosen) => {
      const { abilityId, version, to, scope, tools, alone } = chosen
      const now = template.abilities.find((a) => a.abilityId === abilityId)
      if (!now || now.version !== version || now.paused || !only(chosen, 'abilityId', 'version', 'to', 'scope', 'tools', 'alone') || !holders(to)) return false
      if (alone !== undefined && now.kind !== 'act') return false
      const covered = scope ?? []
      if (!once(covered) || !covered.every((id) => now.scope?.some((s) => s.id === id)) || (now.scope && to.length && !covered.length)) return false
      if (!CALENDARS.has(abilityId)) return tools === undefined
      return (
        (tools ?? []).length === covered.length && once((tools ?? []).map((t) => t.id)) &&
        (tools ?? []).every((t) => {
          const tool = now.scope?.find((s) => s.id === t.id)?.tool
          return only(t, 'id', 'digest') && covered.includes(t.id) && tool?.digest === t.digest && !tool.changed
        })
      )
    })
  )
}

/** Who gets it, by name. */
function Chosen({ to, none, roles, group }: { to: RightHolder[]; none: string; roles: GroupRole[]; group: GroupView['group'] }) {
  const marks = sameNames(group.members.map((m) => ({ id: m.memberId, name: m.name })))
  const name = (id: string) => {
    const mark = marks.get(id)
    return (group.members.find((m) => m.memberId === id)?.name ?? '') + (id === group.myMemberId ? ' (you)' : '') + (mark ? `, ID ${mark}` : '')
  }
  if (!to.length) return <p className="group-chosen">{none}</p>
  return (
    <ul className="group-chosen">
      {to.map((h) => {
        if (h.kind === 'everyone') return <li key="everyone">Everyone in the Group, now and later</li>
        if (h.kind === 'person') return <li key={h.memberId}>{name(h.memberId)}</li>
        const { roleId, name: called, memberIds } = roles.find((r) => r.roleId === h.roleId)!
        return (
          <li key={roleId}>
            {called}, which is now {memberIds.map(name).join('; ') || 'nobody'}. You are asked about anyone who joins later.
          </li>
        )
      })}
    </ul>
  )
}

function ChosenAbility({ ability: { abilityId, name, about, kind, version, scope, fields }, chosen, roles, group }: {
  ability: AbilityRight
  chosen: Input['abilities'][number] | undefined
  roles: GroupRole[]
  group: GroupView['group']
}) {
  const covered = scope?.filter((s) => chosen?.scope?.includes(s.id)) ?? []
  return (
    <div className="group-ability">
      <div>
        <strong>{name}</strong>
        <span>{about}</span>
      </div>
      {!chosen ? (
        <p className="group-chosen">Left out. Not even you can use it here.</p>
      ) : (
        <>
          <Chosen to={chosen.to} none="Only you" roles={roles} group={group} />
          {scope && (
            <p>
              {covered.length
                ? `Covers ${covered.map((s) => s.name + (s.tool ? `, through ${s.tool.name}${s.tool.account ? ` (${s.tool.account})` : ''} as it is set up now` : '')).join('; ')}.`
                : 'Covers nothing yet, so nobody can use it.'}
            </p>
          )}
          {fields && <p>Gets {fields.input.join(', ')}. Gives back {fields.output.join(', ')}.</p>}
          {kind === 'act' && <p>{chosen.alone ? 'Runs without a yes when only their own words asked for it.' : 'Asks for a yes every time.'}</p>}
        </>
      )}
      <small>{abilityId === 'answer' ? 'Answers' : kind === 'act' ? 'Action' : 'Reading'}, version {version}</small>
    </div>
  )
}

/** A skill as this computer has it. What it says is what the bot will be told in the Group, so it can be read here. */
function ChosenSkill({ skill: { name, version, text } }: { skill: PhoneBotReview['skills'][number] }) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <span>
        {name} <small>version {version}</small>
      </span>
      <button type="button" className="group-approval-quiet" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Read'} ${name}`} onClick={() => setOpen(!open)}>
        {open ? 'Hide' : 'Read it'}
      </button>
      {open && <pre tabIndex={0}>{text}</pre>}
    </li>
  )
}

/** Why nothing was added. Only the service says so, and only once nothing can add it any more. */
function refusedBecause(code: Extract<PhoneBotState, { state: 'refused' }>['code'], phone: string): string {
  const again = `Nothing was added. Ask again on ${phone}.`
  if (code === 'expired') return 'This ran out. ' + again
  if (code === 'stale_revision') return 'Something changed since this was chosen. ' + again
  if (code === 'not_confirmed') return 'This was declined or not confirmed. ' + again
  return again
}

/**
 * The yes, on this computer, to a bot that was chosen on the phone. It says all that was chosen and changes nothing in it:
 * what is not right is asked for again there. What became of it is what the service says, and never worked out here: the
 * time that ran out, a change that is seen, or a question that failed, proves nothing.
 */
function ReviewSheet({ view, review, reading, reload, onClose }: {
  view: GroupView
  review: PhoneBotReview | undefined
  /** The list this review was read from. Another one is a newer word. */
  reading: object | undefined
  reload(): void
  onClose(): void
}) {
  const { group } = view
  const online = useGroupsStore((s) => s.online)
  const groupId = review?.groupId ?? group.groupId
  const catalogue = useGroupRead('groups.personal.list', { groupId })
  const listing = useGroupRead('groups.roles.list', { groupId })
  const offered = useGroupPermissions((s) => s.offered)
  const [busy, setBusy] = useState(false)
  /** What an answer to this window said, or the list as it was when an answer did not come. */
  const [said, setSaid] = useState<PhoneBotState>()
  const [blind, setBlind] = useState<object>()
  const [late, setLate] = useState(false)
  /** What is asked about can't be shown, or is not there as it was. It stays so: a yes is never carried over. */
  const [wrong, setWrong] = useState(false)
  const newest = useRef(reading)
  newest.current = reading
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => void (here.current = false)
  }, [])

  const { value } = catalogue
  const listed = listing.value
  const now: PhoneBotState['state'] | undefined = said?.state ?? (blind && blind === reading ? 'unknown' : review?.now.state)
  const waiting = now === 'confirm_on_computer'
  const together = !!value && !!listed && value.rolesVersion === listed.version
  const bot = value?.bots.find((b) => b.mousseBotId === review?.input.mousseBotId)
  const place = group.channels.find((c) => c.channelId === review?.input.channelId)
  const off =
    !!review && waiting && !busy &&
    ((!!value && value.snapshotId !== review.input.snapshotId) ||
      (together && (!bot || bot.joined || !place || !canShow(review, value.template, listed.roles, group))))
  useEffect(() => {
    if (off) setWrong(true)
  }, [off])
  const expires = review?.expires
  useEffect(() => {
    if (expires === undefined || !waiting || busy) return
    // A little after its time: asked a moment before it, the service still says that this waits, and nothing asks again.
    const timer = setTimeout(() => (setLate(true), reload()), Math.max(expires - Date.now(), 0) + 250)
    return () => clearTimeout(timer)
  }, [expires, waiting, busy, reload])

  const lost = !review || !!catalogue.failed || !!listing.failed
  /** `unasked`: the end of a yes that was not confirmed. The person is told of that one. */
  async function ask(method: 'groups.phone.review.confirm' | 'groups.phone.review.end', unasked = false) {
    if (!review) return
    const { reviewId, digest } = review
    // A computer that slept wakes with a clock that is ahead of the timer.
    if (method === 'groups.phone.review.confirm' && Date.now() >= review.expires) return (setLate(true), reload())
    setBusy(true)
    let answer: PhoneBotState | undefined
    try {
      answer = method === 'groups.phone.review.confirm'
        ? await permissionCall(method, { groupId, reviewId, digest })
        : await permissionCall(method, { groupId, reviewId })
    } catch (error) {
      if (!here.current) return
      // The system's check was not passed, so the yes was never sent. That it is over is for the service to keep.
      if (method === 'groups.phone.review.confirm' && (error as { code?: string } | null)?.code === 'not_confirmed') return ask('groups.phone.review.end', true)
    }
    // Closed meanwhile: the watch or the access was lost, and this answers something that is gone.
    if (!here.current) return
    setBusy(false)
    if (answer?.state === 'added' || answer?.state === 'refused') {
      if (answer.state === 'added') {
        void useGroupsStore.getState().reread()
        permissionsChanged({ groupId, what: 'audience' })
      }
      // As the person wanted it, there is nothing more to say.
      if (method === 'groups.phone.review.confirm' ? answer.state === 'added' : !unasked && answer.state === 'refused') return onClose()
      return setSaid(answer)
    }
    setBlind(newest.current ?? {})
    reload()
  }

  const over = now === 'added' || now === 'refused'
  const state = said ?? review?.now
  let body: ReactNode
  if (state?.state === 'added') body = <p role="status">{bot?.name ?? 'The bot'} was added{place ? ` to #${place.name}` : ''}.</p>
  else if (state?.state === 'refused') body = <p role="alert">{refusedBecause(state.code, review?.phone ?? 'your phone')}</p>
  else if (lost || now === 'unknown') body = <p role="alert">Mousse can’t tell right now whether your bot was added.</p>
  else if (now === 'adding') body = <p role="status">Your bot is being added.</p>
  else if (late) body = <p role="alert">The time for this is over. Mousse is checking what became of it.</p>
  else if (wrong || off) body = <p role="alert">Something changed, or this computer can’t show all that was chosen, so it can’t be added like this. Decline it, and ask again on {review.phone}.</p>
  else if (!together || !bot) body = <DelayedLoader size="small" label="Loading" />
  else {
    const { input, phone, skills } = review
    const { template } = value
    const owner = group.members.find((m) => m.memberId === template.groupOwner)
    body = (
      <>
        <span className="group-own-bot">
          <BotFace look={parseWireBotLook(bot.look) ?? DEFAULT_BOT_LOOK} state="idle" size={20} view="head" still />
          {bot.name}
        </span>
        <GroupFact icon={Smartphone}>
          You chose this on {phone}. It isn’t added yet, and can be until {new Date(review.expires).toLocaleTimeString([], { timeStyle: 'short' })}.
        </GroupFact>
        <GroupFact icon={Eye}>
          You read every conversation here that it is in, and its readers see your name.
          {owner && owner.memberId !== group.myMemberId && ` ${owner.name} reads its answers too, as Group owner.`}
        </GroupFact>
        <GroupFact icon={Lock}>What it reads here stays with this Group.</GroupFact>
        <Question title="What the Group sees about it">
          <p className="group-sheet-about">{input.about || 'Nothing is said about it.'}</p>
        </Question>
        <Question title="Skills it brings along" note={skills.length ? 'Its own instructions, memory and files stay with you.' : undefined}>
          {skills.length ? (
            <ul className="group-chosen-skills">
              {skills.map((skill) => (
                <ChosenSkill key={skill.id} skill={skill} />
              ))}
            </ul>
          ) : (
            <p className="group-chosen">None</p>
          )}
        </Question>
        <Question title="Who can use it">
          {template.abilities.map((ability) => (
            <ChosenAbility key={ability.abilityId} ability={ability} chosen={input.abilities.find((a) => a.abilityId === ability.abilityId)} roles={listed.roles} group={group} />
          ))}
        </Question>
        <Question title="Who may ask for an answer from my private notes" note={privateAnswerNotice}>
          <Chosen to={input.privateAnswers ?? []} none="Nobody" roles={listed.roles} group={group} />
        </Question>
      </>
    )
  }
  const shown = waiting && !lost && !late && !wrong && !off && together && !!bot
  return (
    <SheetFrame
      title={shown && place ? `Add ${bot.name} to #${place.name} in ${group.name}?` : 'Your bot from your phone'}
      busy={busy}
      onClose={onClose}
      footer={
        over ? (
          <button type="button" className="settings-btn" onClick={onClose}>
            Close
          </button>
        ) : lost || late || !waiting ? (
          <button type="button" className="settings-btn" disabled={busy || !online} onClick={() => (reload(), catalogue.reload(), listing.reload())}>
            Check again
          </button>
        ) : (
          <>
            <button type="button" className="settings-btn" disabled={busy || !online} onClick={() => void ask('groups.phone.review.end')}>
              Decline
            </button>
            {!wrong && !off && (
              <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || !shown || !offered.has('groups.phone.review.confirm')} onClick={() => void ask('groups.phone.review.confirm')}>
                Add {bot?.name ?? 'bot'}
              </button>
            )}
          </>
        )
      }
    >
      {body}
    </SheetFrame>
  )
}

/** Shows the request that was opened, for as long as the service hands it to this window. */
export function GroupPhoneBot({ view }: { view: GroupView }) {
  const at = useBotSheet((s) => s.at)
  const reviewId = at && 'reviewId' in at && at.groupId === view.group.groupId ? at.reviewId : undefined
  if (reviewId === undefined) return null
  return <Review key={reviewId} view={view} reviewId={reviewId} />
}
function Review({ view, reviewId }: { view: GroupView; reviewId: string }) {
  const { value, failed, reload } = useGroupRead('groups.phone.review.list', NOTHING)
  const close = useRef(() => openBotSheet(undefined)).current
  // What the person is asked about is what it was when they opened it. Under one ID it never changes.
  const [first, setFirst] = useState<PhoneBotReview>()
  const found = value?.requests.find((r) => r.reviewId === reviewId)
  useEffect(() => {
    if (found && !first) setFirst(found)
  }, [found, first])
  const changed = !!first && !!found && found.digest !== first.digest
  // Dropped with the watch or the access, handed over anew under another ID, or not this person's: it closes at once, and
  // an answer on its way finds nobody. A question that only failed for now is no such word.
  const gone = (!!first || !!value || (!!failed && isRefusal(failed))) && !found && !(failed && !isRefusal(failed))
  useEffect(() => {
    if (gone || changed) close()
  }, [gone, changed, close])
  if (gone || changed || (!first && !found && !failed)) return null
  return <ReviewSheet view={view} review={failed ? undefined : found && first ? { ...first, now: found.now } : found} reading={value} reload={reload} onClose={close} />
}
const NOTHING = {}
