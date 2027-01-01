import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AbilityRight, BotRights, BotRightsChange, GroupCalendarProvider, GroupPermissionCalls, GroupReceiptLine, GroupRole, RightAgreement, RightHolder } from '../../../shared/groupPermissions'
import type { GroupComputerAddRequest } from '../../../shared/groupsComputerPersonal'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import { Eye, Lock, Users } from '../../lib/icons'
import { alikeBotRights, changePermissions, discardPendingBotRights, isRefusal, leftOpen, permissionCall, permissionsChanged, saveBotRights, showPermission, useGroupRead, useOffered, usePendingBotRights, type Changed } from '../../stores/groupPermissions'
import { useBotsStore } from '../../stores/botsStore'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { Segmented, Switch } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { Checkbox } from '../ui/Tick'
import { AboutPage } from '../bots/AgentSettingsParts'
import { BotFace } from '../bots/face/BotFace'
import { ChipPicker, type ChipItem } from './ChipPicker'
import { PersonFace } from './GroupFace'
import { parseWireBotLook } from './groupBotLooks'
import { botsElsewhere, computerDisplayNames, elsewhereWords, type ElsewhereState } from './groupBotsElsewhere'
import { addBotOnComputer, refreshGroupComputers, useGroupComputerBots } from '../../stores/groupComputerBots'
import { GroupFact } from './GroupPane'
import { openBotSheet, useBotSheet, useDetails } from './groupDetails'
import { abilityWords, CANT_CONFIRM, CHANGED_AT_ONCE, GROUP_CHANGED, refusedWords } from './groupNotices'
import { sameNames } from './sameNames'

/** A page of a bot's Agent settings (`GroupBotSettings`), in place of its list. */
export type BotPage = 'use' | 'prompt' | 'tools'
export { openBotSheet, useBotSheet }

const ABOUT_MAX = 2000
export const privateAnswerNotice = 'If you choose yourself by name, your bot can answer you directly when only you and the bot are in the conversation. Sharing with anyone else needs your OK.'
const holderId = (h: RightHolder) => (h.kind === 'everyone' ? 'everyone' : h.kind === 'role' ? 'role:' + h.roleId : 'person:' + h.memberId)
const holder = (id: string): RightHolder =>
  id.startsWith('role:') ? { kind: 'role', roleId: id.slice(5) } : { kind: 'person', memberId: id.slice(7) }

/** Who may use one ability: only the owner, everyone, or the roles and people chosen. There are no exceptions to write. */
function Holders({ view, roles, to, onChange, personal, includeSelf, disabled, none, label }: {
  view: GroupView
  roles: GroupRole[]
  to: RightHolder[]
  onChange(to: RightHolder[]): void
  personal: boolean
  includeSelf?: boolean
  disabled: boolean
  /** What nobody chosen is called. */
  none: string
  label: string
}) {
  const everyone = to.some((h) => h.kind === 'everyone')
  const [choosing, setChoosing] = useState(false)
  const chosen = to.filter((h) => h.kind !== 'everyone')
  const value = everyone ? 'everyone' : choosing || chosen.length ? 'choose' : 'none'
  const { members } = view.group
  const marks = sameNames(members.map((m) => ({ id: m.memberId, name: m.name })))
  const names = (role: GroupRole) => role.memberIds.map((id) => members.find((m) => m.memberId === id)?.name).filter(Boolean).join(', ')
  const items: ChipItem[] = [
    ...roles.map((r) => ({ id: 'role:' + r.roleId, name: r.name, detail: names(r) || 'Nobody yet', leading: <span className="group-initial"><Users size={14} /></span> })),
    ...members
      .filter((m) => m.memberId !== view.group.myMemberId || !personal || includeSelf)
      .map((m) => ({ id: 'person:' + m.memberId,
        name: includeSelf && m.memberId === view.group.myMemberId ? m.name + ' (you)' : m.name,
        mark: marks.get(m.memberId), leading: <PersonFace person={m} group={view.group} /> }))
  ]
  const ids = chosen.map(holderId)
  // Somebody who left has no name to show, and nothing that was given to them.
  const gone = ids.filter((id) => !items.some((i) => i.id === id))
  const picked = roles.filter((r) => ids.includes('role:' + r.roleId))
  /** A yes covers who is in it now, so that is said, also of somebody whose name isn't here yet. */
  const now = (role: GroupRole) => role.memberIds.map((id) => members.find((m) => m.memberId === id)?.name ?? 'somebody new').join(', ') || 'nobody yet'
  return (
    <div className="group-holders">
      <Segmented
        ariaLabel={label}
        disabled={disabled}
        value={value}
        onChange={(next) => {
          setChoosing(next === 'choose')
          onChange(next === 'everyone' ? [{ kind: 'everyone' }] : [])
        }}
        options={[
          { value: 'none', label: none },
          { value: 'choose', label: 'Choose' },
          { value: 'everyone', label: 'Everyone' }
        ]}
      />
      {value === 'choose' && (
        <>
          <ChipPicker
            items={items}
            chosen={ids}
            label={'Add a role or a person: ' + label}
            disabled={disabled}
            onToggle={(id) => onChange(ids.includes(id) ? chosen.filter((h) => holderId(h) !== id) : [...chosen.filter((h) => !gone.includes(holderId(h))), holder(id)])}
          />
          {personal && !!picked.length && <p>{picked.map((r) => `${r.name} now: ${now(r)}.`).join(' ')} You are asked about anyone who joins later.</p>}
        </>
      )}
    </div>
  )
}

type Form = Pick<BotRights, 'about' | 'skills' | 'abilities' | 'privateAnswers'>
const formOf = ({ about, skills, abilities, privateAnswers }: Form): Form => ({ about, skills, abilities, ...(privateAnswers ? { privateAnswers } : {}) })
/** Those that work through a tool set up for Group work. */
const CALENDARS = new Set(['free_busy', 'create_event'])
/**
 * Why this can't be saved: somebody new would be given what covers nothing. Taking away is never held up, whatever else in
 * the sheet doesn't work now.
 */
function unfinished({ abilities }: Form, said?: Form): string | undefined {
  const empty = abilities.find(({ abilityId, to, scope }) => {
    const before = said?.abilities.find((a) => a.abilityId === abilityId)?.to ?? []
    return scope && !scope.some((s) => s.on) && to.some((h) => !before.some((b) => holderId(b) === holderId(h)))
  })
  return empty && `Choose what “${empty.name}” covers.`
}
/**
 * What is being changed, with the calendars there are now: signing in brings some, and a tool can go or change meanwhile.
 * A yes holds only for the tool it was given to. New ones start without one.
 */
function live(form: Form, said: Form): Form {
  return {
    ...form,
    abilities: said.abilities.map((now) => {
      const mine = form.abilities.find((a) => a.abilityId === now.abilityId)
      if (!mine) return now
      return {
        ...now, to: mine.to, ...(mine.alone === undefined ? {} : { alone: mine.alone }),
        ...(now.scope
          ? {
              scope: now.scope.map((s) => {
                const chosen = mine.scope?.find((one) => one.id === s.id)
                if (!chosen) return s
                if (!chosen.on) return { ...s, on: false }
                return chosen.tool?.digest === s.tool?.digest ? { ...s, on: true, ...(chosen.tool ? { tool: chosen.tool } : {}) } : s
              })
            }
          : {})
      }
    })
  }
}
const changeOf = ({ about, skills, abilities, privateAnswers }: Form, personal: boolean): Omit<BotRightsChange, 'groupId' | 'botId'> => ({
  // A Group bot's words are not changed here, and go back as they were read.
  about: personal ? about.trim() : about,
  skills: skills.filter((s) => s.on).map((s) => s.id),
  abilities: abilities.map(({ abilityId, version, to, scope, alone }) => ({
    abilityId, version, to,
    ...(scope ? { scope: scope.filter((s) => s.on).map((s) => s.id) } : {}),
    // A yes names the tool exactly as it is shown. One that can't be used or changed is kept without a yes: it stays off.
    ...(scope && CALENDARS.has(abilityId)
      ? { tools: scope.flatMap((s) => (s.on && s.tool && !s.tool.changed ? [{ id: s.id, digest: s.tool.digest }] : [])) }
      : {}),
    ...(alone === undefined ? {} : { alone })
  })),
  ...(privateAnswers ? { privateAnswers } : {})
})

/**
 * As it is on screen: somebody who left, or a role that was deleted, while this was open is not shown there any more, and
 * the service takes no change that names them. Whoever the service itself names stays: it knows them.
 */
function asShown(form: Form, { group }: GroupView, roles: GroupRole[] | undefined, said?: Form): Form {
  const here = (to: RightHolder[], before: RightHolder[] = []) =>
    to.filter((h) =>
      h.kind === 'everyone' ||
      before.some((b) => holderId(b) === holderId(h)) ||
      (h.kind === 'role' ? !roles || roles.some((r) => r.roleId === h.roleId) : group.members.some((m) => m.memberId === h.memberId))
    )
  return {
    ...form,
    abilities: form.abilities.map((a) => ({ ...a, to: here(a.to, said?.abilities.find((b) => b.abilityId === a.abilityId)?.to) })),
    ...(form.privateAnswers ? { privateAnswers: here(form.privateAnswers, said?.privateAnswers) } : {})
  }
}

/** The same choices as they were sent, on what there is now. */
function formSent({ about, skills, abilities, privateAnswers }: Omit<BotRightsChange, 'groupId' | 'botId'>, on: Form): Form {
  return {
    about,
    skills: on.skills.map((s) => ({ ...s, on: skills.includes(s.id) })),
    abilities: on.abilities.map((a) => {
      const mine = abilities.find((b) => b.abilityId === a.abilityId)
      if (!mine) return a
      return {
        ...a, to: mine.to, ...(mine.alone === undefined ? {} : { alone: mine.alone }),
        ...(a.scope ? { scope: a.scope.map((s) => ({ ...s, on: !!mine.scope?.includes(s.id) })) } : {})
      }
    }),
    ...(privateAnswers ? { privateAnswers } : {})
  }
}

/** The roles something is given to here. */
function chosenRoles({ abilities, privateAnswers }: Form, roles: GroupRole[]): GroupRole[] {
  const chosen = new Set([...abilities.flatMap((a) => a.to), ...(privateAnswers ?? [])].flatMap((h) => (h.kind === 'role' ? [h.roleId] : [])))
  return roles.filter((r) => chosen.has(r.roleId))
}

export function Question({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  const id = useId()
  return (
    <section className="group-sheet-part" aria-labelledby={id}>
      <h4 id={id}>{title}</h4>
      {note && <p>{note}</p>}
      {children}
    </section>
  )
}

/**
 * What an ability covers, and through which tool. Choosing one gives it to nobody: that is chosen beside it. One that was
 * chosen and can't be used now stays in sight and stays off. It holds up nothing else.
 */
function Covers({ ability: { abilityId, name, to, scope, fields }, always, disabled, onChange }: {
  ability: AbilityRight
  /** The owner of a personal bot uses it too, so it counts also when nobody else does. */
  always: boolean
  disabled: boolean
  onChange(scope: NonNullable<AbilityRight['scope']>): void
}) {
  if (!scope?.length || !(always || to.length || scope.some((s) => s.on))) return null
  const calendars = CALENDARS.has(abilityId)
  /** A yes to one as it is shown now, also when it changed. */
  const allow = (id: string) =>
    onChange(scope.map((one) => (one.id === id ? { ...one, on: true, ...(one.tool ? { tool: { ...one.tool, changed: undefined } } : {}) } : one)))
  return (
    <div className="group-covers">
      <div className="group-ticks" role="group" aria-label={`What ${name} covers`}>
        {scope.map((s) => {
          const gone = calendars && !s.tool
          const from = s.tool && s.tool.name + (s.tool.account ? ` (${s.tool.account})` : '')
          const changed = s.on && s.tool?.changed
          return (
            <div key={s.id}>
            <label data-gone={gone || undefined}>
              <Checkbox
                checked={s.on}
                disabled={disabled || (gone && !s.on)}
                onChange={(e) => (e.target.checked ? allow(s.id) : onChange(scope.map((one) => (one.id === s.id ? { ...one, on: false } : one))))}
              />
              <span>
                {s.name}
                {(from || gone) && <small>{gone ? (s.on ? 'Not available now, so it is off' : 'Not available now') : changed ? `${from}, changed since you allowed it` : from}</small>}
              </span>
            </label>
            {changed && (
              <button type="button" className="group-approval-quiet" aria-label={`Allow ${s.name} again for ${name}`} disabled={disabled} onClick={() => allow(s.id)}>
                Allow again
              </button>
            )}
            </div>
          )
        })}
      </div>
      {fields && <p>Gets {fields.input.join(', ')}. Gives back {fields.output.join(', ')}.</p>}
      {calendars && <p>These are only the calendars set up for Group work. Ticking one gives it to nobody: who can use it is chosen above.</p>}
    </div>
  )
}

const STATES: Record<GroupCalendarProvider['state'], string> = {
  ready: 'Connected', needs_sign_in: 'Not signed in', unreachable: 'Can’t be reached now', no_calendar: 'No calendar in this account'
}
/**
 * The calendars this person signs in to for what their bots do in Groups, apart from their own connections. Only those
 * Mousse knows are there: no address to type. Being signed in gives nobody anything, and allows no changed tool again.
 */
function GroupCalendars({ groupId, disabled, onChanged }: { groupId: string; disabled: boolean; onChanged(): void }) {
  const offers = useOffered(groupId)
  const offered = offers('groups.tools.list') && offers('groups.tools.signIn') && offers('groups.tools.cancel')
  const { value, reload } = useGroupRead('groups.tools.list', offered ? { groupId } : undefined)
  const [attempt, setAttempt] = useState<{ toolId: string; attemptId: string }>()
  const [leaving, setLeaving] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  /** The sign-in going on. An answer to any other one is not looked at. */
  const going = useRef<string | undefined>(undefined)
  const cancel = useCallback(async () => {
    const attemptId = going.current
    going.current = undefined
    if (attemptId !== undefined) await permissionCall('groups.tools.cancel', { groupId, attemptId }).catch(() => {})
  }, [groupId])
  // Nobody waits for it any more.
  useEffect(() => () => void cancel(), [cancel])
  const again = () => {
    reload()
    onChanged()
  }
  async function signIn(toolId: string) {
    const attemptId = crypto.randomUUID().replaceAll('-', '')
    going.current = attemptId
    setAttempt({ toolId, attemptId })
    setProblem('')
    let words = ''
    try {
      await permissionCall('groups.tools.signIn', { groupId, toolId, attemptId })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      words = code === 'not_confirmed' ? refusedWords(code) : isRefusal(code) ? 'This sign-in didn’t work. Nothing was connected.' : 'Can’t tell whether this sign-in worked. What is connected now is shown here.'
    }
    if (going.current !== attemptId) return
    going.current = undefined
    setAttempt(undefined)
    setProblem(words)
    // Also after a failure: what is there now is what the service says.
    again()
  }
  async function remove(toolId: string) {
    setBusy(true)
    setProblem('')
    const answer = await changePermissions('groups.tools.remove', toolId, { groupId, toolId })
    setBusy(false)
    if ('unknown' in answer) setProblem(CANT_CONFIRM)
    else if ('refused' in answer) setProblem(refusedWords(answer.refused))
    else setLeaving(undefined)
    again()
  }
  const providers = value?.providers ?? []
  if (!attempt && (!offered || !providers.length)) return null
  const off = disabled || busy || !!attempt
  return (
    <Question title="Calendars for Group work" note="Used only for what your bots do in Groups. Your own connections are never used here. Signing in gives a calendar to nobody.">
      <ul className="group-calendars">
        {providers.map(({ toolId, name, state, account }) => {
          const signing = attempt?.toolId === toolId
          return (
            <li key={toolId}>
              <span>
                <strong>{name}</strong>
                <small role="status">{signing ? 'Finish signing in in your browser.' : [account, STATES[state]].filter(Boolean).join(' · ')}</small>
              </span>
              {signing ? (
                <button type="button" className="settings-btn" onClick={() => (setAttempt(undefined), void cancel().then(again))}>
                  Cancel
                </button>
              ) : state === 'needs_sign_in' ? (
                <button type="button" className="settings-btn" aria-label={'Sign in to ' + name} disabled={off} onClick={() => void signIn(toolId)}>
                  Sign in
                </button>
              ) : (
                offers('groups.tools.remove') && leaving !== toolId && (
                  <button type="button" className="settings-btn" aria-label={'Disconnect ' + name} disabled={off} onClick={() => setLeaving(toolId)}>
                    Disconnect
                  </button>
                )
              )}
              {leaving === toolId && !signing && state !== 'needs_sign_in' && (
                <div className="group-calendars-leave">
                  <p>This computer forgets the sign-in, and calendars from {name} stop working for your bots. To end Mousse’s access altogether, remove it in your {name} account too.</p>
                  <button type="button" className="settings-btn" disabled={busy} onClick={() => setLeaving(undefined)}>
                    Keep
                  </button>
                  <button type="button" className="settings-btn danger" aria-label={'Disconnect ' + name + ' now'} disabled={off} onClick={() => void remove(toolId)}>
                    Disconnect
                  </button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {problem && <p role="alert">{problem}</p>}
    </Question>
  )
}

/** The three questions of a bot's sheet. Presets only: nothing here is suggested by a bot. */
function SheetForm({ view, form, rights, roles, disabled, onChange }: {
  view: GroupView
  form: Form
  rights: Pick<BotRights, 'personal' | 'groupOwner'>
  roles: GroupRole[]
  disabled: boolean
  onChange(form: Form): void
}) {
  const { personal } = rights
  const { myMemberId, members } = view.group
  const botTextUncapped = useGroupsStore((s) => s.uncapped.get(view.group.groupId)?.botText === true)
  const owner = rights.groupOwner !== myMemberId && members.find((m) => m.memberId === rights.groupOwner)?.name
  const ability = (id: string, next: Partial<AbilityRight>) =>
    onChange({ ...form, abilities: form.abilities.map((a) => (a.abilityId === id ? { ...a, ...next } : a)) })
  return (
    <>
      {!personal ? form.about && <p className="group-sheet-about">{form.about}</p> : (
      <Question title="What can it help with?" note="The Group sees this. Its instructions, memory and files stay with you.">
        <textarea aria-label="What can it help with?" rows={2} maxLength={botTextUncapped ? undefined : ABOUT_MAX} placeholder="e.g. Finding a time with me" value={form.about} disabled={disabled} onChange={(e) => onChange({ ...form, about: e.target.value })} />
        {!!form.skills.length && (
          <div className="group-ticks" role="group" aria-label="Skills it brings along">
            {form.skills.map((skill) => (
              <label key={skill.id}>
                <Checkbox
                  checked={skill.on}
                  disabled={disabled}
                  onChange={(e) => onChange({ ...form, skills: form.skills.map((s) => (s.id === skill.id ? { ...s, on: e.target.checked } : s)) })}
                />
                {skill.name}
              </label>
            ))}
          </div>
        )}
      </Question>
      )}
      <Question
        title="Who can use it?"
        note={owner ? `Where it isn’t Everyone, ${owner} reads the answers too, as Group owner.` : undefined}
      >
        {form.abilities.map((a) => (
          <div key={a.abilityId} className="group-ability">
            <div>
              <strong>{a.name}</strong>
              <span>{a.about}</span>
            </div>
            <Holders
              view={view}
              roles={roles}
              personal={personal}
              label={a.name}
              none={personal ? 'Only me' : 'Nobody'}
              to={a.to}
              disabled={disabled}
              onChange={(to) => ability(a.abilityId, { to })}
            />
            {a.paused && (
              <p className="group-ability-paused">
                {a.scope?.some((s) => s.tool?.changed) ? 'A tool behind this has changed. It stays off until you allow it again.' : 'What this gives has changed. Nobody can use it until you save this.'}
              </p>
            )}
            <Covers ability={a} always={personal} disabled={disabled} onChange={(scope) => ability(a.abilityId, { scope })} />
            {a.kind === 'act' && a.alone !== undefined && !!a.to.length && (
              <div className="group-ability-alone">
                <span>Runs without a yes when only their own words asked for it</span>
                <Switch label={`${a.name} runs without a yes`} checked={a.alone} disabled={disabled} onChange={(alone) => ability(a.abilityId, { alone })} />
              </div>
            )}
          </div>
        ))}
        {!form.abilities.length && <p>It has no abilities to give yet.</p>}
      </Question>
      {form.privateAnswers && (
        <Question title="Who may ask for an answer from my private notes?" note={privateAnswerNotice}>
          <Holders
            includeSelf
            view={view}
            roles={roles}
            personal={personal}
            label="Answers from my private notes"
            none="Nobody"
            to={form.privateAnswers}
            disabled={disabled}
            onChange={(privateAnswers) => onChange({ ...form, privateAnswers })}
          />
        </Question>
      )}
    </>
  )
}

const RESULTS: Record<GroupReceiptLine['result'], string> = {
  read: 'Answered', done: 'Done', refused: 'Refused', unknown: 'May have gone through', sent_with_ok: 'Sent with your OK'
}
/** For somebody who can't change it: what it helps with, and what they can use. Who else can is not theirs to know. */
function SheetToRead({ form, owner }: { form: Form; owner?: string }) {
  const usable = form.abilities.filter((a) => !a.paused)
  return (
    <>
      {form.about && <p className="group-sheet-about">{form.about}</p>}
      <Question title="What you can use" note={owner && `This is ${owner}’s bot, so ${owner} reads every conversation here that it is in.`}>
        {usable.map((a) => (
          <div key={a.abilityId} className="group-ability">
            <div>
              <strong>{a.name}</strong>
              <span>{a.about}</span>
            </div>
          </div>
        ))}
        {!usable.length && <p>Nothing yet.</p>}
      </Question>
    </>
  )
}

/** What was read, done and refused, a page at a time. It has no content. */
function BotRecord({ view, botId, cursor }: { view: GroupView; botId: string; cursor?: string }) {
  const { value, failed } = useGroupRead('groups.receipts.list', { groupId: view.group.groupId, botId, ...(cursor ? { cursor } : {}) })
  /** The page after this one that was asked for. */
  const [more, setMore] = useState<string>()
  const name = (id: string) => view.group.members.find((m) => m.memberId === id)?.name ?? 'Former member'
  if (!value) return failed ? <p>Can’t show this right now.</p> : <DelayedLoader size="small" label="Loading" />
  if (!value.receipts.length) return cursor ? null : <p>Nothing yet.</p>
  return (
    <>
      <ul className="group-record">
        {value.receipts.map((r) => (
          <li key={r.id}>
            <span>{name(r.askerId)} · {abilityWords(r.ability)}</span>
            <small>{RESULTS[r.result]} · {new Date(r.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small>
          </li>
        ))}
      </ul>
      {value.next && (more === value.next ? (
        <BotRecord view={view} botId={botId} cursor={more} />
      ) : (
        <button type="button" className="group-approval-quiet" onClick={() => setMore(value.next)}>
          Show more
        </button>
      ))}
    </>
  )
}

/** One question for the owner of a bot, about somebody who came in through a role or as the Group's new owner. */
function Agreement({ view, agreement, botName, busy, onAnswer }: {
  view: GroupView
  agreement: RightAgreement & { roleName?: string }
  botName: string
  busy: boolean
  onAnswer(yes: boolean): void
}) {
  const who = view.group.members.find((m) => m.memberId === agreement.memberId)?.name ?? 'Somebody'
  const role = agreement.roleName ?? 'a role'
  return (
    <div className="group-agreement" role="group" aria-label={`${who} and ${botName}`}>
      <p>
        {agreement.kind === 'joined_role'
          ? `${who} joined ${role}. Let them use what ${role} can use with ${botName}?`
          : `${who} is the Group owner now and would read ${botName}’s answers. Is that all right?`}
      </p>
      <span>
        <button type="button" className="settings-btn" disabled={busy} onClick={() => onAnswer(false)}>
          No
        </button>
        <button type="button" className="settings-btn" disabled={busy} onClick={() => onAnswer(true)}>
          Yes
        </button>
      </span>
    </div>
  )
}

export function SheetFrame({ title, busy, footer, onClose, children }: { title: string; busy: boolean; footer: ReactNode; onClose(): void; children: ReactNode }) {
  return createPortal(
    <Modal
      open
      title={title}
      className="group-dialog group-sheet settings-scope"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={footer}
    >
      {children}
    </Modal>,
    document.body
  )
}

/** Who can use a bot and what it covers: the Can use page of its Agent settings. Saving goes back to the list. */
export function GroupBotAccess({ view, botId, onClose }: { view: GroupView; botId: string; onClose(): void }) {
  const { groupId } = view.group
  const online = useGroupsStore((s) => s.online)
  const offers = useOffered(groupId)
  const { value: rights, failed, behind, reload } = useGroupRead('groups.rights.read', { groupId, botId }, true, true)
  const { value: listed } = useGroupRead('groups.roles.list', offers('groups.roles.list') ? { groupId } : undefined)
  const pending = usePendingBotRights(groupId, botId)
  /** `from`: the sheet as it was when this was begun. `rolesVersion`: that of the roles as they were looked at. */
  const [edited, setEdited] = useState<{ from: BotRights; form: Form; rolesVersion?: number }>()
  /** Sent, and never answered: it is finished first, exactly as it was sent. */
  const [sent, setSent] = useState<(Omit<BotRightsChange, 'groupId'> & { expectedVersion: number }) | undefined>(() => leftOpen('groups.rights.save', { groupId, botId }))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState(sent ? CANT_CONFIRM : '')
  const [record, setRecord] = useState(false)
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (problem || pending?.status === 'conflict' || pending?.status === 'failed' || pending?.status === 'refused' || pending?.status === 'unknown') {
      alert.current?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [problem, pending?.status])
  const bot = view.group.bots.find((b) => b.botId === botId)
  // Taken out of the Group meanwhile.
  useEffect(() => {
    if (!bot) onClose()
  }, [bot, onClose])
  // Who can use it was shown to somebody who may change it. Nothing of that stays with one who may not any more.
  const ended = !!rights && !rights.canEdit
  useEffect(() => {
    if (!ended) return
    setEdited(undefined)
    setSent(undefined)
    setProblem('')
  }, [ended])
  useEffect(() => {
    if (pending?.status === 'refused') setSent(undefined)
  }, [pending?.status])
  if (!bot) return null
  const close = () => {
    if (pending?.status === 'refused') discardPendingBotRights(groupId, botId)
    onClose()
  }
  const effectiveSent = sent ?? (pending?.status === 'unknown' ? pending.sent : undefined)
  const isUnknown = !!effectiveSent || pending?.status === 'unknown'
  const saving = pending?.status === 'saving'
  const rightsConflict = pending?.status === 'conflict' && pending.conflictKind === 'rights' && !edited
  const rolesConflict = pending?.status === 'conflict' && pending.conflictKind === 'roles' && !edited
  const toolConflict = pending?.status === 'conflict' && pending.conflictKind === 'tool' && !edited
  const pendingFailed = pending?.status === 'failed' && !edited
  const pendingRefused = pending?.status === 'refused' && !edited
  const displayRights = ended ? rights : (rights ?? pending?.optimistic)
  const baseRights = rights ?? pending?.base ?? pending?.optimistic
  const form = ended && rights
    ? formOf(rights)
    : effectiveSent
      ? baseRights && formSent(effectiveSent, formOf(baseRights))
      : edited
        ? (rights ? live(edited.form, rights) : edited.form)
        : pending?.optimistic
          ? (rights ? live(formOf(pending.optimistic), rights) : formOf(pending.optimistic))
          : rights && formOf(rights)
  const missing = form && (edited || pendingFailed || toolConflict) && !isUnknown ? unfinished(form, rights) : undefined
  // Another sheet meanwhile is shown before saving. Any change in the Group makes a newer version, also one that leaves
  // this sheet as it was: that is no reason to begin again.
  const outdated = (!!edited && !!rights && !isUnknown && !alikeBotRights(edited.from, rights)) || rightsConflict
  const canEdit = !!displayRights?.canEdit && offers('groups.rights.save')
  // A yes to a role is one to who was in it then. Also somebody who left and came back is another one, under the same name.
  const recheck = displayRights?.personal && edited && !isUnknown && listed && listed.version !== edited.rolesVersion ? chosenRoles(edited.form, listed.roles) : []
  const recheckNames = rolesConflict ? (pending?.changedRoleNames ?? []) : recheck.map((r) => r.name)
  const settle = (answer: Changed<'groups.rights.agree'>) => {
    setBusy(false)
    if ('unknown' in answer) return setProblem(CANT_CONFIRM)
    if ('refused' in answer) {
      reload()
      return setProblem(refusedWords(answer.refused))
    }
    const shown = showPermission('groups.rights.read', { groupId, botId }, answer.done)
    permissionsChanged({ groupId, what: 'approvals' })
    // Only the answer changed: what is being edited goes on from the version it made.
    if (shown) setEdited((now) => now && { ...now, from: answer.done })
  }
  function save() {
    if (!form || !displayRights) return
    const base = rights ?? pending?.base ?? displayRights
    const change = effectiveSent ?? {
      botId,
      ...(displayRights.personal ? { rolesVersion: edited ? edited.rolesVersion : (pending?.change?.rolesVersion ?? listed?.version) } : {}),
      ...changeOf(asShown(form, view, listed?.roles, rights), displayRights.personal)
    }
    const optimistic: BotRights = {
      ...base,
      about: displayRights.personal ? form.about.trim() : form.about,
      skills: form.skills,
      abilities: form.abilities,
      ...(form.privateAnswers ? { privateAnswers: form.privateAnswers } : {})
    }
    setProblem('')
    saveBotRights({
      groupId,
      botId,
      base: edited?.from ?? (toolConflict && pending?.server ? pending.server : base),
      change,
      optimistic,
      ...(effectiveSent ? { sent: effectiveSent } : {})
    })
    onClose()
  }
  async function agree(agreementId: string, yes: boolean) {
    setBusy(true)
    setProblem('')
    settle(await changePermissions('groups.rights.agree', agreementId, { groupId, botId, expectedVersion: rights!.version, agreementId, yes }))
  }
  const seeNewVersion = () => {
    discardPendingBotRights(groupId, botId)
    setEdited(undefined)
    setProblem('')
    reload()
  }
  const roles = listed?.roles ?? []
  // The record is for the bot's owner and the Group owner.
  const mayAudit = offers('groups.receipts.list') && (bot.ownerMemberId === view.group.myMemberId || displayRights?.groupOwner === view.group.myMemberId)
  const dirtyOrPaused = !!edited || isUnknown || pendingFailed || toolConflict || !!displayRights?.abilities.some((a) => a.paused && !a.scope?.some((s) => s.tool?.changed))
  const saveDisabled = busy || !online || (!!behind && !isUnknown) || outdated || !!recheck.length || rolesConflict || (!!displayRights?.personal && !isUnknown && !listed) || !!missing || !dirtyOrPaused || (saving && !edited)
  const pendingMessage =
    pendingRefused ? refusedWords(pending?.code ?? 'access_denied')
      : pending?.status === 'unknown' ? CANT_CONFIRM
        : rightsConflict ? CHANGED_AT_ONCE
          : toolConflict ? GROUP_CHANGED
            : pendingFailed ? refusedWords(pending?.code ?? '')
              : ''
  const shownAlert = problem || (outdated ? CHANGED_AT_ONCE : '') || pendingMessage
  return (
    <AboutPage
      id="use"
      title="Can use"
      onBack={close}
      footer={(outdated || pendingFailed || canEdit) && (
        <>
          {(outdated || pendingFailed) && (
            <button type="button" className="settings-btn" onClick={seeNewVersion}>
              See the new version
            </button>
          )}
          {rightsConflict && pending?.server && form && (
            <button
              type="button"
              className="settings-btn"
              onClick={() => {
                const nextForm = live(formOf(pending.optimistic ?? form), pending.server!)
                setEdited({ from: pending.server!, form: nextForm, rolesVersion: listed?.version })
                discardPendingBotRights(groupId, botId)
                setProblem('')
              }}
            >
              Keep my choice
            </button>
          )}
          {canEdit && (
            <button type="button" className="settings-btn ui-btn-primary" disabled={saveDisabled} onClick={save}>
              {isUnknown || pendingFailed ? 'Try again' : 'Save'}
            </button>
          )}
        </>
      )}
    >
      <div className="group-bot-access">
      {!form || !displayRights ? (
        <>
          {pendingRefused && <p ref={alert} role="alert">{refusedWords(pending?.code ?? 'access_denied')}</p>}
          {failed ? (
            <p role="alert">
              Can’t show this right now.{' '}
              <button type="button" className="group-approval-quiet" onClick={reload}>
                Try again
              </button>
            </p>
          ) : (
            <DelayedLoader size="small" label="Loading" />
          )}
        </>
      ) : (
        <>
          {offers('groups.rights.agree') && !!rights && rights.agreements.map((a) => (
            <Agreement
              key={a.agreementId}
              view={view}
              agreement={{ ...a, roleName: roles.find((r) => r.roleId === a.roleId)?.name }}
              botName={bot.name}
              busy={busy || !online || !canEdit}
              onAnswer={(yes) => void agree(a.agreementId, yes)}
            />
          ))}
          {canEdit ? (
            <SheetForm
              view={view}
              form={form}
              rights={displayRights}
              roles={roles}
              disabled={busy || isUnknown || (!!behind && !saving)}
              onChange={(next) => setEdited({
                from: edited?.from ?? (rights && !saving ? rights : (pending?.base ?? displayRights)),
                form: next,
                rolesVersion: edited ? edited.rolesVersion : (pending?.change?.rolesVersion ?? listed?.version)
              })}
            />
          ) : (
            <SheetToRead
              form={displayRights.set === false ? { ...form, abilities: [] } : form}
              owner={displayRights.personal && bot.ownerMemberId !== view.group.myMemberId ? view.group.members.find((m) => m.memberId === bot.ownerMemberId)?.name : undefined} />
          )}
          {canEdit && displayRights.personal && bot.ownerMemberId === view.group.myMemberId && <GroupCalendars groupId={groupId} disabled={busy || isUnknown || !online} onChanged={reload} />}
          {mayAudit && (
            <section className="group-sheet-part">
              <button type="button" className="group-approval-quiet" aria-expanded={record} onClick={() => setRecord((open) => !open)}>
                Record
              </button>
              {record && <BotRecord view={view} botId={botId} />}
            </section>
          )}
          {saving && !edited && !shownAlert && <p role="status">Saving…</p>}
          {missing && !outdated && !shownAlert && <p role="status">{missing}</p>}
          {(!!recheck.length || rolesConflict) && !outdated && !problem && (
            <p role="alert">
              The Group just changed. Check who is in {recheckNames.length ? recheckNames.join(' and ') : 'the chosen roles'} above before you save.{' '}
              <button
                type="button"
                className="group-approval-quiet"
                onClick={() => {
                  if (rolesConflict && pending?.optimistic) {
                    const base = pending.server ?? rights ?? pending.base!
                    setEdited({ from: base, form: formOf(pending.optimistic), rolesVersion: listed?.version })
                    discardPendingBotRights(groupId, botId)
                    return
                  }
                  setEdited((now) => now && { ...now, rolesVersion: listed?.version })
                }}
              >
                Go on
              </button>
            </p>
          )}
          {shownAlert && (
            <p ref={alert} role="alert">
              {shownAlert === CHANGED_AT_ONCE && !outdated ? GROUP_CHANGED : shownAlert}
            </p>
          )}
        </>
      )}
      </div>
    </AboutPage>
  )
}

/** Adds one of this person's own bots, with the same sheet. It starts fresh: nothing it knows comes along. */
function AddSheet({ view, onClose, offered }: { view: GroupView; onClose(): void; offered: boolean }) {
  const { group, channel } = view
  const { groupId, spaceId } = group
  const online = useGroupsStore((s) => s.online)
  const offers = useOffered(groupId)
  const { value, failed, reload } = useGroupRead('groups.personal.list', offered ? { groupId } : undefined)
  const { value: listed, failed: unlisted, reload: readRoles } = useGroupRead('groups.roles.list', offered && offers('groups.roles.list') ? { groupId } : undefined)
  const remote = useGroupComputerBots(groupId, spaceId)
  const [left] = useState(() => leftOpen('groups.personal.add', { groupId }))
  const [chosen, setChosen] = useState(left?.mousseBotId ?? '')
  const [snapshotId, setSnapshotId] = useState('')
  const [form, setForm] = useState<Form>()
  /** The one this was opened for. It is chosen as soon as there is all that a choice is made from. */
  const [opening, setOpening] = useState(() => {
    const { at } = useBotSheet.getState()
    return !left && at && 'add' in at ? at.bot : undefined
  })
  if (opening && value && (listed || unlisted || !offers('groups.roles.list'))) {
    setOpening(undefined)
    setChosen(opening)
    setSnapshotId(value.snapshotId)
  }
  /** Sent, and never answered: it is finished first, exactly as it was sent. */
  const [sent, setSent] = useState<Omit<GroupPermissionCalls['groups.personal.add'][0], 'opId'> | undefined>(left)
  /** Remote add saved on main and awaiting a terminal answer or reconnect retry. `before`: from before this was opened. */
  const [remoteSent, setRemoteSent] = useState<{ node: string; computer: string; spaceId: string; request: GroupComputerAddRequest; before?: true }>()
  const busy = useBotSheet((s) => !!s.adding)
  const addingOn = useBotSheet((s) => s.addingOn)
  const [problem, setProblem] = useState(left ? CANT_CONFIRM : '')
  /** Added, but not put in the chosen channel yet. Shows Close only so it is never added again. */
  const [added, setAdded] = useState<{ botName: string; placement: 'pending' | 'refused' }>()
  const pendingForGroup = useMemo(
    () => (spaceId ? remote.pending.find((p) => p.spaceId === spaceId || p.request.groupId === groupId) : undefined),
    [remote.pending, groupId, spaceId]
  )
  useEffect(() => {
    if (!sent && !remoteSent && pendingForGroup && !remote.outcomes.has(pendingForGroup.request.opId)) {
      setRemoteSent({ node: pendingForGroup.node, computer: pendingForGroup.computer, spaceId: pendingForGroup.spaceId, request: pendingForGroup.request, before: true })
      setChosen(`remote:${pendingForGroup.node}:${pendingForGroup.request.mousseBotId}`)
      setProblem((prev) => prev || CANT_CONFIRM)
    }
  }, [sent, remoteSent, pendingForGroup, remote.outcomes])
  /** To whoever asked for one here. One that was asked for before this was opened is not theirs. */
  const tellAdded = (botId: string) => {
    const { at } = useBotSheet.getState()
    if (at && 'add' in at) at.added?.(botId)
  }
  const recoveredOutcome = remoteSent ? remote.outcomes.get(remoteSent.request.opId) : undefined
  useEffect(() => {
    if (!remoteSent || !recoveredOutcome) return
    setRemoteSent(undefined)
    if (recoveredOutcome.state === 'added') {
      void useGroupsStore.getState().reread()
      permissionsChanged({ groupId, what: 'audience' })
      if (!remoteSent.before && recoveredOutcome.botId) tellAdded(recoveredOutcome.botId)
      onClose()
      return
    }
    if (recoveredOutcome.state === 'refused') {
      void refreshGroupComputers(groupId, spaceId)
      setProblem(refusedWords(recoveredOutcome.reason ?? ''))
      return
    }
    if (recoveredOutcome.state === 'not_in_group') {
      setProblem(elsewhereWords({ computer: recoveredOutcome.computer, state: 'not_in_group', joining: recoveredOutcome.joining }))
      return
    }
    void refreshGroupComputers(groupId, spaceId)
    setProblem(refusedWords('not_available'))
  }, [remoteSent, recoveredOutcome, groupId, spaceId, onClose])
  const place = remoteSent
    ? group.channels.find((c) => c.channelId === remoteSent.request.channelId)
    : sent
      ? group.channels.find((c) => c.channelId === sent.channelId)
      : channel
  // One that was sent may count as joined already, before this window was told that it went through.
  const bots = value?.bots.filter((b) => !b.joined || b.mousseBotId === sent?.mousseBotId) ?? []
  // Ignore Bots list rows for computers that are not current same-Mousse-ID computers, and for self-hosted Groups (no spaceId).
  const allBots = useBotsStore((s) => s.bots)
  const accountNodes = useMemo(() => new Set(spaceId ? remote.computers.map((c) => c.node) : []), [spaceId, remote.computers])
  const computerNames = useMemo(() => computerDisplayNames(remote.computers), [remote.computers])
  const elsewhere = useMemo(
    () => (spaceId ? botsElsewhere(allBots, value?.joinedElsewhere).filter((row) => accountNodes.has(row.node)) : []),
    [spaceId, allBots, value?.joinedElsewhere, accountNodes]
  )
  type RemoteOption = {
    value: string
    node: string
    computer: string
    mousseBotId: string
    name: string
    about: string
    look?: unknown
    state: ElsewhereState
    joining?: boolean
    choosable: boolean
    snapshotId?: string
    rolesVersion?: number
    template?: Omit<BotRights, 'groupId' | 'botId' | 'version'>
    answers?: false
    answersReason?: 'local_only' | 'unavailable'
  }
  const { remoteRows, remoteNotices } = useMemo(() => {
    if (!spaceId) return { remoteRows: [] as RemoteOption[], remoteNotices: [] as string[] }
    const joinedSet = new Set(value?.joinedElsewhere ?? [])
    const rows: RemoteOption[] = []
    const notices: string[] = []
    for (const c of remote.computers) {
      const computerName = computerNames.get(c.node) ?? c.name
      const answer = remote.lists.get(`${groupId}\n${c.node}`)
      const cachedRows = elsewhere.filter((row) => row.node === c.node)
      if (answer?.state === 'ok' && !c.offline && answer.bots && answer.template && answer.snapshotId) {
        for (const b of answer.bots) {
          if (b.joined && !(remoteSent?.node === c.node && remoteSent.request.mousseBotId === b.mousseBotId)) continue
          rows.push({
            value: `remote:${c.node}:${b.mousseBotId}`,
            node: c.node,
            computer: computerName,
            mousseBotId: b.mousseBotId,
            name: b.name,
            about: b.about,
            look: b.look,
            state: 'ready',
            choosable: true,
            snapshotId: answer.snapshotId,
            rolesVersion: answer.rolesVersion,
            template: answer.template,
            ...(b.answers === false ? { answers: false as const, ...(b.answersReason ? { answersReason: b.answersReason } : {}) } : {})
          })
        }
        continue
      }
      if (c.offline || answer?.state === 'offline') {
        const source = answer?.bots?.length
          ? answer.bots
              .filter((b) => !b.joined || (remoteSent?.node === c.node && remoteSent.request.mousseBotId === b.mousseBotId))
              .map((b) => ({
                mousseBotId: b.mousseBotId,
                name: b.name,
                about: b.about,
                look: b.look
              }))
          : cachedRows.map((b) => ({ mousseBotId: b.mousseBotId, name: b.name, about: '', look: b.look }))
        if (!source.length) {
          notices.push(elsewhereWords({ computer: computerName, state: 'offline' }))
        }
        for (const b of source) {
          rows.push({
            value: `remote:${c.node}:${b.mousseBotId}`,
            node: c.node,
            computer: computerName,
            mousseBotId: b.mousseBotId,
            name: b.name,
            about: b.about,
            look: b.look,
            state: 'offline',
            choosable: false
          })
        }
        continue
      }
      if (answer?.state === 'not_in_group') {
        if (!cachedRows.length) {
          notices.push(elsewhereWords({ computer: computerName, state: 'not_in_group', joining: answer.joining }))
        }
        for (const b of cachedRows) {
          if (joinedSet.has(b.mousseBotId)) continue
          rows.push({
            value: `remote:${c.node}:${b.mousseBotId}`,
            node: c.node,
            computer: computerName,
            mousseBotId: b.mousseBotId,
            name: b.name,
            about: '',
            look: b.look,
            state: 'not_in_group',
            joining: answer.joining,
            choosable: false
          })
        }
        continue
      }
      if (answer?.state === 'not_available') continue
      // Still waiting for this computer's list answer: show Bots list rows unchoosable until it answers.
      for (const b of cachedRows) {
        rows.push({
          value: `remote:${c.node}:${b.mousseBotId}`,
          node: c.node,
          computer: computerName,
          mousseBotId: b.mousseBotId,
          name: b.name,
          about: '',
          look: b.look,
          state: 'ready',
          choosable: false
        })
      }
    }
    return { remoteRows: rows, remoteNotices: notices }
  }, [spaceId, remote.computers, remote.lists, computerNames, groupId, elsewhere, value?.joinedElsewhere, remoteSent])

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const b of bots) counts.set(b.name.toLowerCase(), (counts.get(b.name.toLowerCase()) ?? 0) + 1)
    for (const b of remoteRows) counts.set(b.name.toLowerCase(), (counts.get(b.name.toLowerCase()) ?? 0) + 1)
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name))
  }, [bots, remoteRows])

  const bot = bots.find((b) => b.mousseBotId === chosen)
  const remoteBot = remoteRows.find((b) => b.value === chosen && (b.choosable || (remoteSent?.node === b.node && remoteSent.request.mousseBotId === b.mousseBotId)))
  const isRemote = !!remoteSent || chosen.startsWith('remote:')
  const activeTemplate = isRemote ? (remoteBot?.template ?? (remoteSent ? remote.lists.get(`${groupId}\n${remoteSent.node}`)?.template : undefined)) : value?.template
  const activeSnapshotId = isRemote ? remoteBot?.snapshotId : value?.snapshotId
  const activeRolesVersion = isRemote ? remoteBot?.rolesVersion : value?.rolesVersion
  const now =
    !isRemote && bot && value
      ? sent
        ? formSent(sent, value.template)
        : live(form ?? { ...formOf(value.template), about: bot.about }, value.template)
      : isRemote && remoteBot && activeTemplate
        ? remoteSent
          ? formSent(remoteSent.request, activeTemplate)
          : live(form ?? { ...formOf(activeTemplate), about: remoteBot.about }, activeTemplate)
        : undefined
  const changed =
    !sent &&
    !remoteSent &&
    (isRemote
      ? !!remoteBot && (!snapshotId || snapshotId !== activeSnapshotId || (offers('groups.roles.list') && listed?.version !== activeRolesVersion))
      : !!bot && (!snapshotId || snapshotId !== value?.snapshotId || listed?.version !== value?.rolesVersion))
  const missing = now && !sent && !remoteSent ? unfinished(now) : undefined
  // What was sent and never answered is sent again exactly as it was, under the same operation: it needs no list, and the
  // service checks it again as the first time. So a list that can't be read now does not keep it from being finished.
  const botName =
    remoteBot?.name ??
    bot?.name ??
    value?.bots.find((b) => b.mousseBotId === sent?.mousseBotId)?.name ??
    (remoteSent ? remote.lists.get(`${groupId}\n${remoteSent.node}`)?.bots?.find((b) => b.mousseBotId === remoteSent.request.mousseBotId)?.name : undefined) ??
    'Your bot'
  const selectedAnswers = isRemote ? remoteBot?.answers : bot?.answers
  const selectedAnswersReason = isRemote ? remoteBot?.answersReason : bot?.answersReason
  const modelWarning =
    !added && !sent && !remoteSent && selectedAnswers === false
      ? selectedAnswersReason === 'local_only'
        ? `${botName} can’t answer in Groups: its model runs only on ${isRemote && remoteBot ? remoteBot.computer : 'this computer'}. Pick a cloud model for it in its settings to have it answer here.`
        : `${botName} can’t answer in Groups with its current model. Pick a cloud model for it in its settings to have it answer here.`
      : undefined

  async function addRemote() {
    const { at, adding } = useBotSheet.getState()
    if (!offered || !at || !('add' in at) || at.groupId !== groupId || adding) return
    if (!remoteSent && (!now || !remoteBot || !remoteBot.snapshotId || changed)) return
    const targetNode = remoteSent?.node ?? remoteBot!.node
    const targetComputer = remoteSent?.computer ?? remoteBot!.computer
    const targetSpaceId = remoteSent?.spaceId ?? spaceId
    if (!targetSpaceId) return
    const request: GroupComputerAddRequest = remoteSent?.request ?? {
      snapshotId: snapshotId || remoteBot!.snapshotId!,
      groupId,
      channelId: channel.channelId,
      mousseBotId: remoteBot!.mousseBotId,
      opId: crypto.randomUUID().replaceAll('-', ''),
      ...changeOf(asShown(now!, view, listed?.roles), true)
    }
    useBotSheet.setState({ adding: true, addingOn: targetComputer })
    setProblem('')
    try {
      const answer = await addBotOnComputer(targetNode, targetComputer, targetSpaceId, request)
      if (useBotSheet.getState().at !== at) return
      useBotSheet.setState({ adding: false, addingOn: undefined })
      if (answer.state === 'added') {
        setRemoteSent(undefined)
        void useGroupsStore.getState().reread()
        permissionsChanged({ groupId, what: 'audience' })
        if (!remoteSent?.before) tellAdded(answer.botId)
        onClose()
        return
      }
      if (answer.state === 'unknown') {
        setRemoteSent({ ...remoteSent, node: targetNode, computer: targetComputer, spaceId: targetSpaceId, request })
        setProblem(CANT_CONFIRM)
        return
      }
      if (answer.state === 'offline') {
        setRemoteSent({ ...remoteSent, node: targetNode, computer: targetComputer, spaceId: targetSpaceId, request })
        setProblem(elsewhereWords({ computer: targetComputer, state: 'offline' }))
        return
      }
      if (answer.state === 'not_in_group') {
        setRemoteSent(undefined)
        setProblem(elsewhereWords({ computer: targetComputer, state: 'not_in_group', joining: answer.joining }))
        return
      }
      if (answer.state === 'refused') {
        setRemoteSent(undefined)
        void refreshGroupComputers(groupId, spaceId)
        setProblem(refusedWords(answer.reason))
        return
      }
      setRemoteSent(undefined)
      void refreshGroupComputers(groupId, spaceId)
      setProblem(refusedWords('not_available'))
    } catch (error) {
      if (useBotSheet.getState().at !== at) return
      useBotSheet.setState({ adding: false, addingOn: undefined })
      const code = (error as { code?: string } | null)?.code
      if (code === 'not_confirmed') {
        setProblem(refusedWords('not_confirmed'))
        return
      }
      setProblem(refusedWords(code ?? 'not_available'))
    }
  }

  async function add() {
    if (isRemote) return addRemote()
    const { at, adding } = useBotSheet.getState()
    if (!offered || !at || !('add' in at) || at.groupId !== groupId || adding) return
    if (!sent && (!now || !bot || changed)) return
    useBotSheet.setState({ adding: true, addingOn: undefined })
    setProblem('')
    const change = sent ?? { snapshotId, groupId, channelId: channel.channelId, mousseBotId: bot!.mousseBotId, ...changeOf(asShown(now!, view, listed?.roles), true) }
    const answer = await changePermissions('groups.personal.add', change.mousseBotId, change)
    if (useBotSheet.getState().at !== at) return
    useBotSheet.setState({ adding: false, addingOn: undefined })
    if ('unknown' in answer) {
      setSent(change)
      return setProblem(CANT_CONFIRM)
    }
    if ('refused' in answer) {
      if (answer.refused !== 'not_confirmed') {
        setSent(undefined)
        // It may be here already, from another of this person's computers.
        reload()
      }
      return setProblem(sent && answer.refused === 'not_confirmed' ? CANT_CONFIRM : refusedWords(answer.refused))
    }
    void useGroupsStore.getState().reread()
    permissionsChanged({ groupId, what: 'audience' })
    if (!left || sent !== left) tellAdded(answer.done.botId)
    if (answer.done.placed === false && answer.done.placement) {
      setSent(undefined)
      return setAdded({ botName, placement: answer.done.placement })
    }
    onClose()
  }
  // Admission itself can invalidate the offer. Hide the form during that
  // refresh without turning a pending operation into a retry on remount.
  if (busy) {
    const busyTitle = addingOn ? `Adding on ${addingOn}…` : 'Adding your bot'
    return (
      <SheetFrame title={busyTitle} busy footer={null} onClose={onClose}>
        <DelayedLoader size="small" label={busyTitle} />
      </SheetFrame>
    )
  }
  if (!offered) return null
  const where = place ? `#${place.name}` : 'that channel'
  // A read that can pass is asked again by itself, with growing pauses; Retry asks now.
  const local = failed ? (
    <p role="alert">
      {isRefusal(failed) ? 'Can’t show your bots right now.' : 'Can’t show your bots right now. Retrying…'}{' '}
      <button type="button" className="group-approval-quiet" onClick={reload}>
        Retry
      </button>
    </p>
  ) : (
    <DelayedLoader size="small" label="Loading" />
  )
  const anyRemote = remoteRows.length > 0
  const retrying = !!sent || !!remoteSent
  return (
    <SheetFrame
      title={added ? `${added.botName} added` : place ? 'Add your bot to #' + place.name : 'Add your bot'}
      busy={busy}
      onClose={onClose}
      footer={
        added ? (
          <button type="button" className="settings-btn" onClick={onClose}>
            Close
          </button>
        ) : (
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || (!retrying && (!now || changed || !!missing))} onClick={() => void add()}>
            {retrying ? 'Try again' : `Add ${(isRemote ? remoteBot?.name : bot?.name) ?? 'bot'}`}
          </button>
        )
      }
    >
      {added ? (
        <p role="status">
          {added.placement === 'pending'
            ? `${added.botName} was added, but it isn’t in ${where} yet.`
            : `${added.botName} was added, but it couldn’t be put in ${where}. You can add it there from the channel.`}
        </p>
      ) : opening || (!value && !anyRemote && !remoteNotices.length) ? (
        local
      ) : !bots.length && !anyRemote && !remoteNotices.length ? (
        <p>All of your bots are here already.</p>
      ) : (
        <>
          {!value && local}
          {(!!bots.length || anyRemote) && (
            <Select
              ariaLabel="Your bot"
              placeholder="Choose a bot"
              value={chosen}
              disabled={busy || retrying}
              onChange={(id) => {
                setChosen(id)
                if (id.startsWith('remote:')) {
                  const picked = remoteRows.find((r) => r.value === id)
                  setSnapshotId(picked?.snapshotId ?? '')
                } else {
                  setSnapshotId(value?.snapshotId ?? '')
                }
                setForm(undefined)
                setProblem('')
              }}
              options={[
                ...bots.map((b) => ({
                  value: b.mousseBotId,
                  textValue: b.name,
                  ...(anyRemote ? { group: 'On this computer' } : {}),
                  label: (
                    <span className="group-own-bot">
                      <BotFace look={parseWireBotLook(b.look) ?? DEFAULT_BOT_LOOK} state="idle" size={20} view="head" still />
                      {b.name}
                    </span>
                  )
                })),
                ...remoteRows.map((b) => {
                  const dup = duplicateNames.has(b.name.toLowerCase())
                  const faceLook = typeof b.look === 'string'
                    ? (parseWireBotLook(b.look) ?? DEFAULT_BOT_LOOK)
                    : ((b.look as typeof DEFAULT_BOT_LOOK | undefined) ?? DEFAULT_BOT_LOOK)
                  return {
                    value: b.value,
                    textValue: `${b.name} ${b.computer}`,
                    group: `On ${b.computer}`,
                    disabled: !b.choosable,
                    ...(b.state === 'ready' ? {} : { description: elsewhereWords(b) }),
                    label: (
                      <span className="group-own-bot">
                        <BotFace look={faceLook} state="idle" size={20} view="head" still />
                        {dup ? `${b.name} · ${b.computer}` : b.name}
                      </span>
                    )
                  }
                })
              ]}
            />
          )}
          {remoteNotices.map((notice) => (
            <p key={notice} role="status">
              {notice}
            </p>
          ))}
          {changed && activeTemplate && (
            <p role="alert">
              Something changed while this was open. Check what is chosen below before you add it.{' '}
              <button
                type="button"
                className="group-approval-quiet"
                disabled={busy}
                onClick={() => {
                  setProblem('')
                  if (isRemote) {
                    if (activeSnapshotId) setSnapshotId(activeSnapshotId)
                    void refreshGroupComputers(groupId, spaceId)
                    readRoles()
                    return
                  }
                  if (listed?.version === value?.rolesVersion) return setSnapshotId(value!.snapshotId)
                  reload()
                  readRoles()
                }}
              >
                Go on
              </button>
            </p>
          )}
          {now && activeTemplate && (
            <>
              <GroupFact icon={Eye}>You read every conversation here that it is in, and its readers see your name.</GroupFact>
              <GroupFact icon={Lock}>What it reads here stays with this Group.</GroupFact>
              <SheetForm view={view} form={now} rights={activeTemplate} roles={listed?.roles ?? []} disabled={busy || retrying} onChange={setForm} />
              {!isRemote && <GroupCalendars groupId={groupId} disabled={busy || retrying || !online} onChanged={reload} />}
            </>
          )}
        </>
      )}
      {modelWarning && <p role="status">{modelWarning}</p>}
      {!added && missing && !problem && <p role="status">{missing}</p>}
      {!added && problem && <p role="alert">{problem}</p>}
    </SheetFrame>
  )
}

/** The dialog that adds one of this person's own bots. */
export function GroupBotSheet({ view }: { view: GroupView }) {
  const at = useBotSheet((s) => s.at)
  const adding = useBotSheet((s) => s.adding)
  const offers = useOffered(view.group.groupId)
  const close = useRef(() => openBotSheet(undefined)).current
  const details = useDetails(view)
  const here = at && (at === details || (('add' in at || 'reviewId' in at) && at.groupId === view.group.groupId)) ? at : undefined
  // Another Group is on screen, or another channel than that of the details.
  useEffect(() => {
    if (at && !here) close()
  }, [at, here, close])
  // `GroupPhoneBot` and `GroupBotSettings` show the others.
  if (here && 'add' in here) {
    const offered = offers('groups.personal.add')
    return offered || adding ? <AddSheet view={view} onClose={close} offered={offered} /> : null
  }
  return null
}
