import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AbilityRight, BotRights, GroupPermissionCalls, GroupRole, RightHolder } from '../../../shared/groupPermissions'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import { Eye, Lock, Smartphone } from '../../lib/icons'
import { isRefusal, permissionCall, permissionsChanged, useGroupRead, useOffered } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { DelayedLoader } from '../ui/DelayedLoader'
import { BotFace } from '../bots/face/BotFace'
import { parseWireBotLook } from './groupBotLooks'
import { Question, SheetFrame } from './GroupBotSheet'
import { GroupFact } from './GroupPane'
import { CANT_CONFIRM, refusedWords } from './groupNotices'
import { sameNames } from './sameNames'

type Input = GroupPermissionCalls['groups.personal.add'][0]
type Template = GroupPermissionCalls['groups.personal.list'][1]['template']
/**
 * One of this person's own bots that they asked to add from their phone (docs/plans/groups-phone-admission.md).
 * `input`: exactly what was chosen there. `skills`: the chosen ones as this computer has them, which is what the bot gets.
 */
export type PhoneBotRequest = {
  phone: string
  expires: number
  input: Input
  skills: { id: string; name: string; version: string; text: string }[]
}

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
function canShow({ input, skills }: PhoneBotRequest, template: Template, roles: GroupRole[], { members }: GroupView['group']): boolean {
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
    only(input, 'groupId', 'channelId', 'mousseBotId', 'opId', 'snapshotId', 'about', 'skills', 'abilities', 'privateAnswers') &&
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
function ChosenSkill({ skill: { name, version, text } }: { skill: PhoneBotRequest['skills'][number] }) {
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

/**
 * The yes, on this computer, to a bot that was chosen on the phone. It says all that was chosen and changes nothing in it:
 * what is not right is asked for again there. The press sends the phone's own request, so it can never add the bot twice.
 */
export function GroupPhoneBot({ view, request, onDecline, onClose }: {
  view: GroupView
  request: PhoneBotRequest
  /** Ends the request for good, also after a system check that was not passed. */
  onDecline(): Promise<void>
  onClose(): void
}) {
  const { group } = view
  const { groupId } = group
  // What the person is asked about is what was there when they were asked, whatever is handed in later.
  const [{ input, phone, expires, skills }] = useState(() => structuredClone(request))
  const [me] = useState(group.myMemberId)
  const online = useGroupsStore((s) => s.online)
  const offers = useOffered(groupId)
  const { value, failed } = useGroupRead('groups.personal.list', { groupId: input.groupId })
  const { value: listed } = useGroupRead('groups.roles.list', { groupId: input.groupId })
  const [busy, setBusy] = useState<'add' | 'decline'>()
  /** Sent, and never answered: it may be added already, so all there is to do is finish it. */
  const [sent, setSent] = useState(false)
  /** It can't be added any more, and why. */
  const [over, setOver] = useState('')
  const [problem, setProblem] = useState('')
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => void (here.current = false)
  }, [])

  const again = `Nothing was added. Ask again on ${phone}.`
  const ranOut = 'This ran out. ' + again
  const changed = 'Something changed since this was chosen. ' + again
  const bot = value?.bots.find((b) => b.mousseBotId === input.mousseBotId)
  const place = group.channels.find((c) => c.channelId === input.channelId)
  const together = !!value && !!listed && value.rolesVersion === listed.version
  /** Another Group, or another person's window: what was sent for this one is not theirs to finish. */
  const elsewhere = input.groupId !== groupId || group.myMemberId !== me
  const wrong =
    elsewhere || (!!value && value.snapshotId !== input.snapshotId)
      ? changed
      : together && (!bot || bot.joined || !place || !canShow({ input, phone, expires, skills }, value.template, listed.roles, group))
        ? 'This computer can’t show all that was chosen, so it can’t be added. ' + again
        : ''
  // Once it is wrong it stays so: a yes is never carried over to something else, or back.
  useEffect(() => {
    if (wrong && !sent && !busy) setOver((before) => before || wrong)
  }, [wrong, sent, busy])
  useEffect(() => {
    if (sent || busy) return
    const timer = setTimeout(() => setOver((before) => before || ranOut), Math.max(expires - Date.now(), 0))
    return () => clearTimeout(timer)
  }, [expires, sent, busy, ranOut])
  const ends = over || (sent && elsewhere ? 'This can’t be finished here. Check whether the bot is in the Group.' : sent || busy ? '' : wrong)
  const ready = together && offers('groups.personal.add')

  async function add() {
    // A computer that slept wakes with a clock that is ahead of the timer.
    if (!sent && Date.now() >= expires) return setOver(ranOut)
    setBusy('add')
    setProblem('')
    try {
      await permissionCall('groups.personal.add', input)
    } catch (error) {
      if (!here.current) return
      const code = (error as { code?: string } | null)?.code
      setBusy(undefined)
      if (code === 'not_confirmed') {
        if (sent) return setProblem(CANT_CONFIRM)
        setOver('This was not confirmed. ' + again)
        // It was never sent. If this doesn't arrive either, the request runs out by itself.
        return void onDecline().catch(() => {})
      }
      if (!isRefusal(code)) {
        setSent(true)
        return setProblem(CANT_CONFIRM)
      }
      return setOver(code === 'stale_revision' ? changed : code === 'expired' ? ranOut : refusedWords(code!))
    }
    if (!here.current) return
    void useGroupsStore.getState().reread()
    permissionsChanged({ groupId, what: 'audience' })
    onClose()
  }
  async function decline() {
    setBusy('decline')
    setProblem('')
    try {
      await onDecline()
    } catch {
      if (!here.current) return
      setBusy(undefined)
      return setProblem('This couldn’t be declined yet. Try again.')
    }
    if (here.current) onClose()
  }

  let body: ReactNode
  if (ends) body = <p role="alert">{ends}</p>
  else if (sent) body = <p>Mousse sent this and got no answer. {bot?.name ?? 'The bot'} may be here already.</p>
  else if (!value || !listed || !bot || !together) body = failed ? <p role="alert">Can’t show this right now.</p> : <DelayedLoader size="small" label="Loading" />
  else {
    const { template } = value
    const owner = group.members.find((m) => m.memberId === template.groupOwner)
    body = (
      <>
        <span className="group-own-bot">
          <BotFace look={parseWireBotLook(bot.look) ?? DEFAULT_BOT_LOOK} state="idle" size={20} view="head" still />
          {bot.name}
        </span>
        <GroupFact icon={Smartphone}>
          You chose this on {phone}. It isn’t added yet, and can be until {new Date(expires).toLocaleTimeString([], { timeStyle: 'short' })}.
        </GroupFact>
        <GroupFact icon={Eye}>
          You read every conversation here that it is in, and its readers see your name.
          {owner && owner.memberId !== me && ` ${owner.name} reads its answers too, as Group owner.`}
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
        <Question title="Who may ask for an answer from my private notes" note="You see every such answer first, and nothing is sent without your OK.">
          <Chosen to={input.privateAnswers ?? []} none="Nobody" roles={listed.roles} group={group} />
        </Question>
      </>
    )
  }
  return (
    <SheetFrame
      title={place && bot ? `Add ${bot.name} to #${place.name} in ${group.name}?` : 'Add your bot?'}
      busy={!!busy}
      onClose={onClose}
      footer={
        ends ? (
          <button type="button" className="settings-btn" onClick={onClose}>
            Close
          </button>
        ) : (
          <>
            {!sent && (
              <button type="button" className="settings-btn" disabled={!!busy || !online} onClick={() => void decline()}>
                Decline
              </button>
            )}
            <button type="button" className="settings-btn ui-btn-primary" disabled={!!busy || !online || !ready} onClick={() => void add()}>
              {sent ? 'Try again' : `Add ${bot?.name ?? 'bot'}`}
            </button>
          </>
        )
      }
    >
      {body}
      {problem && !ends && <p role="alert">{problem}</p>}
    </SheetFrame>
  )
}
