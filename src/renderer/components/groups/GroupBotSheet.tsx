import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { AbilityRight, BotRights, BotRightsChange, GroupPermissionCalls, GroupReceiptLine, GroupRole, RightAgreement, RightHolder } from '../../../shared/groupPermissions'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import { Eye, Lock, Users } from '../../lib/icons'
import { changePermissions, permissionsChanged, showPermission, useGroupRead, useOffered, type Changed } from '../../stores/groupPermissions'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { Segmented, Switch } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { Checkbox } from '../ui/Tick'
import { BotFace } from '../bots/face/BotFace'
import { ChipPicker, type ChipItem } from './ChipPicker'
import { RosterAvatar } from './GroupEditors'
import { parseWireBotLook } from './groupBotLooks'
import { GroupFact } from './GroupPane'
import { abilityWords, CANT_CONFIRM, CHANGED_AT_ONCE, GROUP_CHANGED, refusedWords } from './groupNotices'
import { sameNames } from './sameNames'

/** The bot whose sheet is open, or that one of this person's own is being added. */
type SheetAt = { groupId: string; botId: string } | { groupId: string; add: true }
export const useBotSheet = create<{ at?: SheetAt }>(() => ({}))
export const openBotSheet = (at: SheetAt | undefined) => useBotSheet.setState({ at })

const ABOUT_MAX = 2000
const holderId = (h: RightHolder) => (h.kind === 'everyone' ? 'everyone' : h.kind === 'role' ? 'role:' + h.roleId : 'person:' + h.memberId)
const holder = (id: string): RightHolder =>
  id.startsWith('role:') ? { kind: 'role', roleId: id.slice(5) } : { kind: 'person', memberId: id.slice(7) }

/** Who may use one ability: only the owner, everyone, or the roles and people chosen. There are no exceptions to write. */
function Holders({ view, roles, to, onChange, personal, disabled, none, label }: {
  view: GroupView
  roles: GroupRole[]
  to: RightHolder[]
  onChange(to: RightHolder[]): void
  personal: boolean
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
      .filter((m) => m.memberId !== view.group.myMemberId || !personal)
      .map((m) => ({ id: 'person:' + m.memberId, name: m.name, mark: marks.get(m.memberId), leading: <RosterAvatar name={m.name} /> }))
  ]
  const ids = chosen.map(holderId)
  // Somebody who left has no name to show, and nothing that was given to them.
  const gone = ids.filter((id) => !items.some((i) => i.id === id))
  const picked = roles.filter((r) => ids.includes('role:' + r.roleId))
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
          {personal && !!picked.length && <p>You are asked about anyone who joins {picked.map((r) => r.name).join(' or ')} later.</p>}
        </>
      )}
    </div>
  )
}

type Form = Pick<BotRights, 'about' | 'skills' | 'abilities' | 'privateAnswers'>
const formOf = ({ about, skills, abilities, privateAnswers }: Form): Form => ({ about, skills, abilities, ...(privateAnswers ? { privateAnswers } : {}) })
/** Those that work through a tool set up for Group work. */
const CALENDARS = new Set(['free_busy', 'calendar_details', 'create_event'])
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
/** Whether they say the same, whichever version of the Group each was read at. */
const alike = (a: BotRights, b: BotRights) => JSON.stringify(formOf(a)) === JSON.stringify(formOf(b))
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

function Question({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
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
      {calendars && <p>These are only the calendars set up for Group work. Ticking one lets nobody use it.</p>}
    </div>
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
  const owner = rights.groupOwner !== myMemberId && members.find((m) => m.memberId === rights.groupOwner)?.name
  const ability = (id: string, next: Partial<AbilityRight>) =>
    onChange({ ...form, abilities: form.abilities.map((a) => (a.abilityId === id ? { ...a, ...next } : a)) })
  return (
    <>
      {!personal ? form.about && <p className="group-sheet-about">{form.about}</p> : (
      <Question title="What can it help with?" note="The Group sees this. Its instructions, memory and files stay with you.">
        <textarea aria-label="What can it help with?" rows={2} maxLength={ABOUT_MAX} placeholder="e.g. Finding a time with me" value={form.about} disabled={disabled} onChange={(e) => onChange({ ...form, about: e.target.value })} />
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
        <Question title="Who may ask for an answer from my private notes?" note="You see every such answer first, and nothing is sent without your OK.">
          <Holders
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

function SheetFrame({ title, busy, footer, onClose, children }: { title: string; busy: boolean; footer: ReactNode; onClose(): void; children: ReactNode }) {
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

function EditSheet({ view, botId, onClose }: { view: GroupView; botId: string; onClose(): void }) {
  const { groupId } = view.group
  const online = useGroupsStore((s) => s.online)
  const offers = useOffered(groupId)
  const { value: rights, failed, reload } = useGroupRead('groups.rights.read', { groupId, botId })
  const { value: listed } = useGroupRead('groups.roles.list', offers('groups.roles.list') ? { groupId } : undefined)
  /** `from`: the sheet as it was when this was begun. */
  const [edited, setEdited] = useState<{ from: BotRights; form: Form }>()
  /** Sent, and never answered: it is finished first, exactly as it was sent. */
  const [sent, setSent] = useState<Omit<BotRightsChange, 'groupId'> & { expectedVersion: number }>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [record, setRecord] = useState(false)
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (problem) alert.current?.scrollIntoView?.({ block: 'nearest' })
  }, [problem])
  const bot = view.group.bots.find((b) => b.botId === botId)
  // Taken out of the Group meanwhile.
  useEffect(() => {
    if (!bot) onClose()
  }, [bot, onClose])
  if (!bot) return null
  const form = edited?.form ?? (rights && formOf(rights))
  const missing = form && edited && !sent ? unfinished(form, rights) : undefined
  // Another sheet meanwhile is shown before saving. Any change in the Group makes a newer version, also one that leaves
  // this sheet as it was: that is no reason to begin again.
  const outdated = !!edited && !!rights && !sent && !alike(edited.from, rights)
  const canEdit = !!rights?.canEdit && offers('groups.rights.save')
  const settle = (answer: Changed<'groups.rights.save' | 'groups.rights.agree'>, saved: boolean) => {
    setBusy(false)
    if ('unknown' in answer) return setProblem(CANT_CONFIRM)
    if ('refused' in answer) {
      if (answer.refused === 'not_confirmed') return setProblem(sent && saved ? CANT_CONFIRM : refusedWords(answer.refused))
      if (saved) setSent(undefined)
      reload()
      return setProblem(refusedWords(answer.refused))
    }
    showPermission('groups.rights.read', { groupId, botId }, answer.done)
    permissionsChanged({ groupId, what: 'approvals' })
    if (saved) onClose()
    // Only the answer changed: what is being edited goes on from the version it made.
    else setEdited((now) => now && { ...now, from: answer.done })
  }
  async function save() {
    if (!form || !rights) return
    const change = sent ?? { botId, expectedVersion: rights.version, ...changeOf(asShown(form, view, listed?.roles, rights), rights.personal) }
    setBusy(true)
    setProblem('')
    const answer = await changePermissions('groups.rights.save', botId, { groupId, ...change })
    if ('unknown' in answer) setSent(change)
    settle(answer, true)
  }
  async function agree(agreementId: string, yes: boolean) {
    setBusy(true)
    setProblem('')
    settle(await changePermissions('groups.rights.agree', agreementId, { groupId, botId, expectedVersion: rights!.version, agreementId, yes }), false)
  }
  const roles = listed?.roles ?? []
  // The record is for the bot's owner and the Group owner.
  const mayAudit = offers('groups.receipts.list') && (bot.ownerMemberId === view.group.myMemberId || rights?.groupOwner === view.group.myMemberId)
  return (
    <SheetFrame
      title={bot.name}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          {outdated && (
            <button type="button" className="settings-btn" onClick={() => (setEdited(undefined), setProblem(''))}>
              See the new version
            </button>
          )}
          {canEdit && (
            <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || outdated || !!missing || (!edited && !sent && !rights?.abilities.some((a) => a.paused && !a.scope?.some((s) => s.tool?.changed)))} onClick={() => void save()}>
              {sent ? 'Try again' : 'Save'}
            </button>
          )}
        </>
      }
    >
      {!form || !rights ? (
        failed ? (
          <p role="alert">
            Can’t show this right now.{' '}
            <button type="button" className="group-approval-quiet" onClick={reload}>
              Try again
            </button>
          </p>
        ) : (
          <DelayedLoader size="small" label="Loading" />
        )
      ) : (
        <>
          {offers('groups.rights.agree') && rights.agreements.map((a) => (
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
              rights={rights}
              roles={roles}
              disabled={busy || !!sent}
              onChange={(next) => setEdited({ from: edited?.from ?? rights, form: next })}
            />
          ) : (
            <SheetToRead
              form={rights.set === false ? { ...form, abilities: [] } : form}
              owner={rights.personal && bot.ownerMemberId !== view.group.myMemberId ? view.group.members.find((m) => m.memberId === bot.ownerMemberId)?.name : undefined} />
          )}
          {mayAudit && (
            <section className="group-sheet-part">
              <button type="button" className="group-approval-quiet" aria-expanded={record} onClick={() => setRecord((open) => !open)}>
                Record
              </button>
              {record && <BotRecord view={view} botId={botId} />}
            </section>
          )}
          {missing && !outdated && !problem && <p role="status">{missing}</p>}
          {(problem || outdated) && (
            <p ref={alert} role="alert">
              {problem === CHANGED_AT_ONCE && !outdated ? GROUP_CHANGED : problem || CHANGED_AT_ONCE}
            </p>
          )}
        </>
      )}
    </SheetFrame>
  )
}

/** Adds one of this person's own bots, with the same sheet. It starts fresh: nothing it knows comes along. */
function AddSheet({ view, onClose }: { view: GroupView; onClose(): void }) {
  const { group, channel } = view
  const { groupId } = group
  const online = useGroupsStore((s) => s.online)
  const offers = useOffered(groupId)
  const { value, failed, reload } = useGroupRead('groups.personal.list', { groupId })
  const { value: listed } = useGroupRead('groups.roles.list', offers('groups.roles.list') ? { groupId } : undefined)
  const [chosen, setChosen] = useState('')
  const [form, setForm] = useState<Form>()
  /** Sent, and never answered: it is finished first, exactly as it was sent. */
  const [sent, setSent] = useState<Omit<GroupPermissionCalls['groups.personal.add'][0], 'opId'>>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  // One that was sent may count as joined already, before this window was told that it went through.
  const bots = value?.bots.filter((b) => !b.joined || b.mousseBotId === sent?.mousseBotId) ?? []
  const bot = bots.find((b) => b.mousseBotId === chosen)
  const now = bot && (form ?? (value && { ...formOf(value.template), about: bot.about }))
  const missing = now && !sent ? unfinished(now) : undefined
  async function add() {
    if (!now || !bot) return
    setBusy(true)
    setProblem('')
    const change = sent ?? { groupId, channelId: channel.channelId, mousseBotId: bot.mousseBotId, ...changeOf(asShown(now, view, listed?.roles), true) }
    const answer = await changePermissions('groups.personal.add', bot.mousseBotId, change)
    setBusy(false)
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
    onClose()
  }
  return (
    <SheetFrame
      title={'Add your bot to #' + channel.name}
      busy={busy}
      onClose={onClose}
      footer={
        <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || !now || !!missing} onClick={() => void add()}>
          {sent ? 'Try again' : `Add ${bot?.name ?? 'bot'}`}
        </button>
      }
    >
      {!value ? (
        failed ? <p role="alert">Can’t show your bots right now.</p> : <DelayedLoader size="small" label="Loading" />
      ) : !bots.length ? (
        <p>All of your bots are here already.</p>
      ) : (
        <>
          <Select
            ariaLabel="Your bot"
            placeholder="Choose a bot"
            value={chosen}
            disabled={busy || !!sent}
            onChange={(id) => (setChosen(id), setForm(undefined), setProblem(''))}
            options={bots.map((b) => ({
              value: b.mousseBotId,
              textValue: b.name,
              label: (
                <span className="group-own-bot">
                  <BotFace look={parseWireBotLook(b.look) ?? DEFAULT_BOT_LOOK} state="idle" size={20} view="head" still />
                  {b.name}
                </span>
              )
            }))}
          />
          {now && (
            <>
              <GroupFact icon={Eye}>You read every conversation here that it is in, and its readers see your name.</GroupFact>
              <GroupFact icon={Lock}>What it reads here stays with this Group.</GroupFact>
              <SheetForm view={view} form={now} rights={value.template} roles={listed?.roles ?? []} disabled={busy || !!sent} onChange={setForm} />
            </>
          )}
        </>
      )}
      {missing && !problem && <p role="status">{missing}</p>}
      {problem && <p role="alert">{problem}</p>}
    </SheetFrame>
  )
}

export function GroupBotSheet({ view }: { view: GroupView }) {
  const at = useBotSheet((s) => s.at)
  const offers = useOffered(view.group.groupId)
  const close = useRef(() => openBotSheet(undefined)).current
  const here = at?.groupId === view.group.groupId ? at : undefined
  // Another Group is on screen.
  useEffect(() => {
    if (at && !here) close()
  }, [at, here, close])
  if (!here) return null
  if ('add' in here) return offers('groups.personal.add') ? <AddSheet view={view} onClose={close} /> : null
  return offers('groups.rights.read') ? <EditSheet key={here.botId} view={view} botId={here.botId} onClose={close} /> : null
}
