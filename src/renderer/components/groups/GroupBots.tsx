import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BotLook } from '../../../shared/bots/personal/look'
import { isGroupMemoryChoice, isMemoryChoiceOf, type GroupBotBindingRecord } from '../../../shared/groups'
import { Plus, Search, X } from '../../lib/icons'
import { useGroupsStore, type GroupBotWrite, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { buildGroupBotLooks } from './groupBotLooks'
import { RosterAvatar } from './GroupEditors'
import { GroupBotMemoryDialog } from './GroupBotMemoryDialog'
import { GroupBotToolsDialog } from './GroupBotToolsDialog'

type Request = (method: string, input: unknown) => Promise<unknown>
type Member = GroupView['group']['members'][number]
type GroupBot = GroupView['group']['bots'][number]
type BotForm = {
  mousseBotId: string
  allowed: string[]
  botId?: string
  botName?: string
  setup?: boolean
}

const defaultRequest: Request = (method, input) =>
  window.mousse.platformRequest.request(method as never, input as never)
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
/** Outcomes that may have committed: the same opId is read back, never sent again. */
const UNCERTAIN = new Set([
  'uncertain',
  'unavailable',
  'offline',
  'timeout',
  'service_timeout',
  'service_connection_lost',
  'service_reconnecting'
])
const opId = () => 'bot-' + crypto.randomUUID().replaceAll('-', '')

function mentionSummary(allowed: readonly string[], members: readonly Member[], myMemberId: string) {
  const valid = members.filter((m) => allowed.includes(m.memberId))
  if (valid.length === 0) return 'Nobody can mention it'
  if (valid.length === 1) {
    return valid[0].memberId === myMemberId
      ? 'Only you can mention it'
      : `Only ${valid[0].name} can mention it`
  }
  if (members.length > 1 && valid.length === members.length) return 'Everyone can mention it'
  if (valid.length === 2) {
    const label = (m: Member, first: boolean) =>
      m.memberId === myMemberId ? (first ? 'You' : 'you') : m.name
    return `${label(valid[0], true)} and ${label(valid[1], false)} can mention it`
  }
  return `${valid.length} of ${members.length} people can mention it`
}

function botError(action: 'add' | 'remove' | 'bind', error: unknown, name?: string) {
  const code = codeOf(error)
  if (code === 'stale_revision' || code === 'revision_conflict')
    return 'This Group changed. Try again.'
  if (code === 'access_denied' || code === 'forbidden') {
    if (action === 'add') return 'You don’t have permission to add a bot here.'
    if (action === 'remove') return 'You can’t remove this bot from this computer.'
    return 'This bot runs on another computer, so you can’t change it here.'
  }
  if (code === 'limit') return 'This Group’s server has no room for another bot.'
  if (code === 'update_required') return 'This server needs an update before it can do this.'
  if (code === 'invalid_params' || code === 'invalid_request')
    return 'Check your bot choices and try again.'
  if (action === 'add') return name ? `Couldn’t add ${name}. Try again.` : 'Couldn’t add that bot. Try again.'
  if (action === 'remove')
    return name ? `Couldn’t remove ${name}. Try again.` : 'Couldn’t remove that bot. Try again.'
  return 'Couldn’t save who can mention it. Try again.'
}

/**
 * Your own bots in a Group (issue #3287, D5): add one of this computer's bots, choose who may mention it, remove it.
 * Each write is frozen with its opId in the Groups store until it has an answer, so closing Group info keeps it; a lost
 * one is read back with `groups.commands.status`, never sent again (Rule 4). Shown only when the chat Group client
 * offers the bot ops (Rule 7).
 */
export function GroupBots({
  view,
  localBots,
  onChanged,
  online = true,
  request = defaultRequest
}: {
  view: GroupView
  localBots: readonly { id: string; name: string; look?: BotLook }[]
  /** Its writes stay off until this is done: the next one needs the Group's new revision. */
  onChanged: () => void | Promise<void>
  online?: boolean
  request?: Request
}) {
  const { group } = view
  const runs = group.bots.filter((b) => b.ownerMemberId === group.myMemberId)
  const [bindings, setBindings] = useState<GroupBotBindingRecord[]>([])
  const [memoryChoice, setMemoryChoice] = useState<string>()
  const looks = buildGroupBotLooks(group.bots, bindings, localBots)
  const [loaded, setLoaded] = useState(false)
  const [form, setForm] = useState<BotForm | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<GroupBot | null>(null)
  const [toolsOf, setToolsOf] = useState<{ entry: GroupBot; bound: GroupBotBindingRecord } | null>(null)
  const [memoryOf, setMemoryOf] = useState<{ entry: GroupBot; bound: GroupBotBindingRecord } | null>(null)
  const [memberQuery, setMemberQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const write = useGroupsStore((s) => s.botWrites.get(group.groupId))
  const freeze = (next: GroupBotWrite | null) => useGroupsStore.getState().setBotWrite(group.groupId, next)
  const groupRef = useRef(group.groupId)
  groupRef.current = group.groupId

  const load = useCallback(async () => {
    const targetGroupId = group.groupId
    const bound = (await request('groups.bots.bindings.list', {})) as {
      bindings: GroupBotBindingRecord[]
      memory?: string
    }
    if (groupRef.current !== targetGroupId) return
    setBindings(bound.bindings.filter((b) => b.groupId === targetGroupId))
    setMemoryChoice(bound.memory)
    setLoaded(true)
    setAlert((prev) => (prev === 'Could not read your bots here.' ? null : prev))
  }, [group.groupId, request])

  useEffect(() => {
    setBindings([])
    setLoaded(false)
    setForm(null)
    setConfirmRemove(null)
    setToolsOf(null)
    setMemoryOf(null)
    setMemberQuery('')
    setDialogError(null)
    setAlert(null)
    let active = true
    void load().catch(() => {
      if (active) setAlert('Could not read your bots here.')
    })
    return () => {
      active = false
    }
  }, [load])

  const nameOf = (memberId: string) => {
    const member = group.members.find((m) => m.memberId === memberId)
    return member ? member.name + (memberId === group.myMemberId ? ' (you)' : '') : 'Someone'
  }
  const botName = (mousseBotId: string) =>
    localBots.find((b) => b.id === mousseBotId)?.name ?? 'a bot not on this computer'
  const currentMemberIds = new Set(group.members.map((m) => m.memberId))

  function closeForm() {
    if (busy) return
    setForm(null)
    setMemberQuery('')
    setDialogError(null)
  }

  function openAdd() {
    setAlert(null)
    setDialogError(null)
    setMemberQuery('')
    setForm({ mousseBotId: localBots[0]?.id ?? '', allowed: [group.myMemberId] })
  }

  function openPermissions(entry: GroupBot, bound: GroupBotBindingRecord) {
    setAlert(null)
    setDialogError(null)
    setMemberQuery('')
    setForm({
      mousseBotId: bound.mousseBotId,
      allowed: bound.allowed.filter((id) => currentMemberIds.has(id)),
      botId: entry.botId,
      botName: entry.name
    })
  }

  function openSetup(entry: GroupBot) {
    setAlert(null)
    setDialogError(null)
    setMemberQuery('')
    setForm({
      mousseBotId: localBots[0]?.id ?? '',
      allowed: [group.myMemberId],
      botId: entry.botId,
      botName: entry.name,
      setup: true
    })
  }

  async function finish(done: GroupBotWrite, botId?: string) {
    if (done.kind === 'add' && botId) {
      try {
        await request('groups.bots.bindings.set', {
          groupId: group.groupId,
          botId,
          mousseBotId: done.mousseBotId,
          allowed: done.allowed
        })
      } catch (error) {
        if (UNCERTAIN.has(codeOf(error) ?? '')) {
          setForm(null)
          setMemberQuery('')
          setDialogError(null)
          setAlert('Can’t confirm yet that this bot finished setup. Check again in a moment.')
          return
        }
        // Registration already committed; clear the frozen register op so it is never resent.
        freeze(null)
        setForm(null)
        setDialogError(null)
        setAlert(`${done.name} was added, but who can mention it wasn’t saved. Select Set up to finish.`)
        await onChanged()
        return
      }
    }
    if (done.kind === 'remove') {
      await request('groups.bots.bindings.remove', { groupId: group.groupId, botId: done.botId })
    }
    freeze(null)
    setForm(null)
    setMemberQuery('')
    setDialogError(null)
    setAlert(null)
    await load()
    await onChanged()
  }

  // A refusal is final: the write is forgotten. Anything that may have committed stays frozen.
  function settle(action: 'add' | 'remove', error: unknown, name: string) {
    if (UNCERTAIN.has(codeOf(error) ?? '')) {
      // Close the dialog so the "Can't confirm yet" status and Check again button are visible right away.
      setForm(null)
      setMemberQuery('')
      setDialogError(null)
      return
    }
    freeze(null)
    const message = botError(action, error, name)
    if (action === 'add' && form) setDialogError(message)
    else setAlert(message)
  }

  async function run(next: GroupBotWrite) {
    freeze(next)
    setBusy(true)
    setAlert(null)
    setDialogError(null)
    try {
      if (next.kind === 'add') {
        const added = (await request('groups.bots.register', {
          groupId: group.groupId,
          opId: next.opId,
          expectedRevision: group.revision,
          name: next.name
        })) as { botId: string }
        await finish(next, added.botId)
      } else {
        await request('groups.bots.own.remove', {
          groupId: group.groupId,
          opId: next.opId,
          expectedRevision: group.revision,
          botId: next.botId
        })
        await finish(next)
      }
    } catch (error) {
      settle(next.kind, error, next.name)
    } finally {
      setBusy(false)
    }
  }

  async function checkAgain() {
    if (!write) return
    setBusy(true)
    setAlert(null)
    try {
      const status = (await request('groups.commands.status', {
        groupId: group.groupId,
        opId: write.opId
      })) as { result: { botId?: string } }
      await finish(write, status.result.botId)
    } catch (error) {
      // Only an explicit "never journaled" settles it as not done. A denied lookup is not proof: it stays frozen.
      if (codeOf(error) === 'unknown_operation') {
        freeze(null)
        setAlert(write.kind === 'add' ? 'It wasn’t added. Try again.' : 'It wasn’t removed. Try again.')
      } else {
        setAlert('Still couldn’t confirm. Try again in a moment.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function saveAllowed(botId: string, mousseBotId: string, allowed: string[]) {
    setBusy(true)
    setDialogError(null)
    try {
      await request('groups.bots.bindings.set', {
        groupId: group.groupId,
        botId,
        mousseBotId,
        allowed: allowed.filter((id) => currentMemberIds.has(id))
      })
      setForm(null)
      setMemberQuery('')
      setAlert(null)
      await load()
    } catch (error) {
      setDialogError(botError('bind', error))
    } finally {
      setBusy(false)
    }
  }

  const order = (memberId: string) => group.members.findIndex((m) => m.memberId === memberId)
  function toggle(memberId: string, on: boolean) {
    setForm(
      (f) =>
        f && {
          ...f,
          allowed: on
            ? [...new Set([...f.allowed, memberId])].sort((a, b) => order(a) - order(b))
            : f.allowed.filter((m) => m !== memberId)
        }
    )
  }

  const filteredMembers = group.members.filter((m) =>
    m.name.toLowerCase().includes(memberQuery.trim().toLowerCase())
  )
  const addDisabled = busy || !online || !localBots.length || !!write
  const addTitle = !localBots.length
    ? 'Create a bot on this computer first.'
    : !online
      ? 'Reconnect to add a bot.'
      : undefined
  const activeSummary = form ? mentionSummary(form.allowed, group.members, group.myMemberId) : ''
  const botOptions = localBots.map((b) => ({ value: b.id, label: b.name }))
  const editing = !!form?.botId

  const people = form && (
    <section className="group-picker">
      <h4>
        {editing && !form.setup ? 'People' : 'Who can mention it'}
        <small>
          {group.members.filter((m) => form.allowed.includes(m.memberId)).length} of{' '}
          {group.members.length}
        </small>
      </h4>
      {group.members.length > 5 && (
        <div className="group-search">
          <Search size={14} />
          <input
            aria-label="Search people"
            placeholder="Search people"
            value={memberQuery}
            onChange={(event) => setMemberQuery(event.target.value)}
          />
          {memberQuery && (
            <button
              type="button"
              className="settings-icon-btn"
              title="Clear"
              aria-label="Clear people search"
              onClick={() => setMemberQuery('')}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      {filteredMembers.map((m) => (
        <SettingsRow
          key={m.memberId}
          leading={<RosterAvatar name={m.name} />}
          title={nameOf(m.memberId)}
          description={m.role === 'member' ? undefined : m.role}
          control={
            <Switch
              label={nameOf(m.memberId)}
              checked={form.allowed.includes(m.memberId)}
              disabled={busy || !online}
              onChange={(on) => toggle(m.memberId, on)}
            />
          }
        />
      ))}
      {!filteredMembers.length && <p className="group-bot-dialog-note">No matches</p>}
      {group.members.filter((m) => form.allowed.includes(m.memberId)).length === 0 && (
        <p className="group-bot-dialog-note">
          Nobody can mention this bot yet. You can change this later.
        </p>
      )}
    </section>
  )

  return (
    <>
      <SettingsGroup
        className="group-bots"
        title="Your bots here"
        action={
          <button
            type="button"
            className="settings-btn"
            disabled={addDisabled}
            title={addTitle}
            onClick={openAdd}
          >
            <Plus size={14} />
            Add your bot
          </button>
        }
      >
        {runs.length === 0 && (
          <p className="group-bot-empty">
            {localBots.length
              ? 'No bots of yours here.'
              : 'No bots of yours here. Create a bot on this computer to add one.'}
          </p>
        )}
        {runs.map((entry) => {
          const bound = bindings.find((b) => b.botId === entry.botId)
          const tools = bound?.tools?.filter((id) => !isGroupMemoryChoice(id)).length
          const description = entry.inactive
            ? 'Inactive'
            : bound
              ? `Answers as ${botName(bound.mousseBotId)} · ${mentionSummary(bound.allowed, group.members, group.myMemberId)}`
              : loaded
                ? 'Not answering on this computer'
                : undefined
          return (
            <SettingsRow
              key={entry.botId}
              className={'group-bot-row' + (entry.inactive ? ' is-inactive' : '')}
              leading={<RosterAvatar name={entry.name} bot look={looks.get(entry.botId)} />}
              title={entry.name}
              description={description}
            >
              <div className="group-bot-actions">
                {!entry.inactive &&
                  (bound ? (
                    <>
                      <button
                        type="button"
                        className="settings-btn"
                        aria-label={'Who can mention ' + entry.name}
                        disabled={busy || !online}
                        onClick={() => openPermissions(entry, bound)}
                      >
                        People
                      </button>
                      <button
                        type="button"
                        className="settings-btn"
                        aria-label={'Tools for ' + entry.name}
                        disabled={busy || !online}
                        onClick={() => {
                          setAlert(null)
                          setToolsOf({ entry, bound })
                        }}
                      >
                        Tools{tools ? ` · ${tools}` : ''}
                      </button>
                      <button
                        type="button"
                        className="settings-btn"
                        aria-label={'Memory for ' + entry.name}
                        disabled={busy || !online}
                        onClick={() => {
                          setAlert(null)
                          setMemoryOf({ entry, bound })
                        }}
                      >
                        Memory{bound.tools?.some((id) => isMemoryChoiceOf(id, memoryChoice)) ? ' · On' : ''}
                      </button>
                    </>
                  ) : (
                    loaded &&
                    localBots.length > 0 && (
                      <button
                        type="button"
                        className="settings-btn"
                        aria-label={'Set up ' + entry.name}
                        disabled={busy || !online || !!write}
                        onClick={() => openSetup(entry)}
                      >
                        Set up
                      </button>
                    )
                  ))}
                <button
                  type="button"
                  className="settings-btn danger"
                  aria-label={'Remove ' + entry.name}
                  disabled={busy || !online || !!write}
                  onClick={() => {
                    setAlert(null)
                    setConfirmRemove(entry)
                  }}
                >
                  Remove
                </button>
              </div>
            </SettingsRow>
          )
        })}
        {write && !busy && (
          <div className="group-bot-notice" role="status">
            <span>
              Can&apos;t confirm yet that {write.name} was{' '}
              {write.kind === 'add' ? 'added' : 'removed'}. Check again in a moment.
            </span>
            <button
              type="button"
              className="settings-btn"
              disabled={!online}
              onClick={() => void checkAgain()}
            >
              Check again
            </button>
          </div>
        )}
        {alert && (
          <p className="group-bot-alert" role="alert">
            {alert}
          </p>
        )}
      </SettingsGroup>
      {form &&
        createPortal(
          <Modal
            open
            title={
              form.setup
                ? 'Set up ' + form.botName
                : editing
                  ? 'Who can mention ' + form.botName
                  : 'Add your bot'
            }
            className="group-dialog settings-scope"
            closeDisabled={busy}
            onClose={closeForm}
            footer={
              <>
                <span role="status">{activeSummary}</span>
                <button type="button" className="settings-btn" disabled={busy} onClick={closeForm}>
                  Cancel
                </button>
                {editing ? (
                  <button
                    type="button"
                    className="settings-btn ui-btn-primary"
                    disabled={busy || !online || !form.mousseBotId}
                    onClick={() => void saveAllowed(form.botId!, form.mousseBotId, form.allowed)}
                  >
                    Save
                  </button>
                ) : (
                  <button
                    type="button"
                    className="settings-btn ui-btn-primary"
                    disabled={busy || !online || !!write || !form.mousseBotId}
                    onClick={() =>
                      void run({
                        kind: 'add',
                        opId: opId(),
                        mousseBotId: form.mousseBotId,
                        name: botName(form.mousseBotId),
                        allowed: form.allowed.filter((id) => currentMemberIds.has(id))
                      })
                    }
                  >
                    Add
                  </button>
                )}
              </>
            }
          >
            {editing && !form.setup ? (
              <p>Answers as {botName(form.mousseBotId)}.</p>
            ) : (
              <div className="group-bot-dialog-field">
                <span>Your bot</span>
                <Select
                  ariaLabel="Your bot"
                  value={form.mousseBotId}
                  options={botOptions}
                  disabled={busy || !online}
                  onChange={(value) => setForm((f) => f && { ...f, mousseBotId: value })}
                />
              </div>
            )}
            {people}
            {dialogError && <p role="alert">{dialogError}</p>}
          </Modal>,
          document.body
        )}
      {toolsOf && (
        <GroupBotToolsDialog
          name={toolsOf.entry.name}
          groupName={group.name}
          bound={toolsOf.bound}
          online={online}
          request={request}
          onClose={() => setToolsOf(null)}
          onSaved={() => {
            setToolsOf(null)
            void load().catch(() => setAlert('Could not read your bots here.'))
          }}
        />
      )}
      {memoryOf && (
        <GroupBotMemoryDialog
          name={memoryOf.entry.name}
          groupName={group.name}
          bound={memoryOf.bound}
          online={online}
          request={request}
          onClose={() => setMemoryOf(null)}
          onSaved={() => {
            setMemoryOf(null)
            void load().catch(() => setAlert('Could not read your bots here.'))
          }}
        />
      )}
      {confirmRemove &&
        createPortal(
          <Modal
            open
            title={'Remove ' + confirmRemove.name + '?'}
            className="group-dialog settings-scope"
            closeDisabled={busy}
            onClose={() => {
              if (!busy) setConfirmRemove(null)
            }}
            footer={
              <>
                <button
                  type="button"
                  className="settings-btn"
                  disabled={busy}
                  onClick={() => setConfirmRemove(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="settings-btn danger"
                  aria-label={'Confirm removing ' + confirmRemove.name}
                  disabled={busy || !online || !!write}
                  onClick={() => {
                    const target = confirmRemove
                    setConfirmRemove(null)
                    void run({
                      kind: 'remove',
                      opId: opId(),
                      botId: target.botId,
                      name: target.name
                    })
                  }}
                >
                  Remove
                </button>
              </>
            }
          >
            <p>
              Remove {confirmRemove.name} from {group.name}? Members won&apos;t be able to mention
              it here. Your bot stays on this computer.
            </p>
          </Modal>,
          document.body
        )}
    </>
  )
}
