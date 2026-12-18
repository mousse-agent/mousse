import { useCallback, useEffect, useRef, useState } from 'react'
import type { GroupBotBindingRecord } from '../../../shared/groups'
import type { GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { RosterAvatar } from './GroupEditors'

type Request = (method: string, input: unknown) => Promise<unknown>
const defaultRequest: Request = (method, input) => window.mousse.platformRequest.request(method as never, input as never)
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
/** Outcomes that may have committed: the same opId is read back, never sent again. */
const UNCERTAIN = new Set(['uncertain', 'unavailable', 'offline', 'timeout', 'service_timeout', 'service_connection_lost'])
const opId = () => 'bot-' + crypto.randomUUID().replaceAll('-', '')

type Write =
  | { kind: 'add'; opId: string; mousseBotId: string; name: string; allowed: string[] }
  | { kind: 'remove'; opId: string; botId: string; name: string }

/**
 * Your own bots in a Group (issue #3287, D5): add one of this computer's bots, choose who may mention it, remove it.
 * Each write keeps one opId until it has an answer; a lost one is read back with `groups.commands.status`, never sent
 * again (Rule 4). Shown only when the chat Group client offers the bot ops (Rule 7).
 */
export function GroupBots({
  view,
  localBots,
  onChanged,
  request = defaultRequest
}: {
  view: GroupView
  localBots: readonly { id: string; name: string }[]
  onChanged: () => void
  request?: Request
}) {
  const { group } = view
  const [runs, setRuns] = useState<{ botId: string; name: string }[]>([])
  const [bindings, setBindings] = useState<GroupBotBindingRecord[]>([])
  const [form, setForm] = useState<{ mousseBotId: string; allowed: string[]; botId?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; alert?: true } | null>(null)
  const pending = useRef<Write | null>(null)
  const [, rerender] = useState(0)

  const load = useCallback(async () => {
    const [listed, bound] = await Promise.all([
      request('groups.bots.list', { groupId: group.groupId }) as Promise<{ bots: { botId: string; name: string }[] }>,
      request('groups.bots.bindings.list', {}) as Promise<{ bindings: GroupBotBindingRecord[] }>
    ])
    setRuns(listed.bots)
    setBindings(bound.bindings.filter((b) => b.groupId === group.groupId))
  }, [group.groupId, request])
  useEffect(() => {
    void load().catch(() => setNote({ text: 'Could not read your bots here.', alert: true }))
  }, [load])

  const nameOf = (memberId: string) => {
    const member = group.members.find((m) => m.memberId === memberId)
    return member ? member.name + (memberId === group.myMemberId ? ' (you)' : '') : 'Someone'
  }
  const botName = (mousseBotId: string) => localBots.find((b) => b.id === mousseBotId)?.name ?? 'a bot of yours'

  async function finish(write: Write, botId?: string) {
    if (write.kind === 'add' && botId)
      await request('groups.bots.bindings.set', { groupId: group.groupId, botId, mousseBotId: write.mousseBotId, allowed: write.allowed })
    if (write.kind === 'remove') await request('groups.bots.bindings.remove', { groupId: group.groupId, botId: write.botId })
    pending.current = null
    setForm(null)
    setNote(null)
    await load()
    onChanged()
  }

  async function run(write: Write) {
    pending.current = write
    setBusy(true)
    setNote(null)
    try {
      if (write.kind === 'add') {
        const added = (await request('groups.bots.register', {
          groupId: group.groupId,
          opId: write.opId,
          expectedRevision: group.revision,
          name: write.name
        })) as { botId: string }
        await finish(write, added.botId)
      } else {
        await request('groups.bots.remove', {
          groupId: group.groupId,
          opId: write.opId,
          expectedRevision: group.revision,
          botId: write.botId
        })
        await finish(write)
      }
    } catch (error) {
      settle(error)
    } finally {
      setBusy(false)
      rerender((n) => n + 1)
    }
  }

  function settle(error: unknown) {
    if (UNCERTAIN.has(codeOf(error) ?? '')) {
      setNote({ text: "Can't confirm yet. Check again in a moment." })
      return
    }
    pending.current = null
    setNote({ text: codeOf(error) === 'stale_revision' ? 'The Group changed. Try again.' : 'That didn’t work. Try again.', alert: true })
  }

  async function checkAgain() {
    const write = pending.current
    if (!write) return
    setBusy(true)
    try {
      const status = (await request('groups.commands.status', { groupId: group.groupId, opId: write.opId })) as {
        result: { botId?: string }
      }
      await finish(write, status.result.botId)
    } catch (error) {
      if (codeOf(error) === 'unknown_operation') {
        pending.current = null
        setNote({ text: write.kind === 'add' ? 'It wasn’t added. Try again.' : 'It wasn’t removed. Try again.', alert: true })
      } else settle(error)
    } finally {
      setBusy(false)
    }
  }

  async function saveAllowed(botId: string, mousseBotId: string, allowed: string[]) {
    setBusy(true)
    try {
      await request('groups.bots.bindings.set', { groupId: group.groupId, botId, mousseBotId, allowed })
      setForm(null)
      await load()
    } catch {
      setNote({ text: 'Could not save who can mention it.', alert: true })
    } finally {
      setBusy(false)
    }
  }

  function toggle(memberId: string, on: boolean) {
    setForm((f) => f && { ...f, allowed: on ? [...f.allowed, memberId].sort((a, b) => order(a) - order(b)) : f.allowed.filter((m) => m !== memberId) })
  }
  const order = (memberId: string) => group.members.findIndex((m) => m.memberId === memberId)

  const people = form && (
    <fieldset className="group-bot-people">
      <legend>Who can mention it</legend>
      {group.members.map((m) => (
        <label key={m.memberId}>
          <input
            type="checkbox"
            aria-label={nameOf(m.memberId)}
            checked={form.allowed.includes(m.memberId)}
            onChange={(event) => toggle(m.memberId, event.target.checked)}
          />
          {nameOf(m.memberId)}
        </label>
      ))}
    </fieldset>
  )

  return (
    <SettingsGroup title="Your bots here">
      {runs.length === 0 && <p className="group-bots-empty">No bots of yours here.</p>}
      {runs.map((entry) => {
        const bound = bindings.find((b) => b.botId === entry.botId)
        const count = bound?.allowed.length ?? 0
        return (
          <SettingsRow
            key={entry.botId}
            leading={<RosterAvatar name={entry.name} bot />}
            title={entry.name}
            description={
              bound
                ? `Answers as ${botName(bound.mousseBotId)} · ${count} ${count === 1 ? 'person' : 'people'} can mention it`
                : 'Not answering'
            }
            control={
              <>
                {bound && (
                  <button
                    className="settings-btn"
                    aria-label={'Who can mention ' + entry.name}
                    disabled={busy}
                    onClick={() => setForm({ mousseBotId: bound.mousseBotId, allowed: [...bound.allowed], botId: entry.botId })}
                  >
                    Who can mention
                  </button>
                )}
                <button
                  className="settings-btn"
                  aria-label={'Remove ' + entry.name}
                  disabled={busy || !!pending.current}
                  onClick={() => void run({ kind: 'remove', opId: opId(), botId: entry.botId, name: entry.name })}
                >
                  Remove
                </button>
              </>
            }
          />
        )
      })}
      {form?.botId && (
        <div className="group-bot-form" role="group" aria-label="Who can mention it">
          {people}
          <button className="settings-btn" disabled={busy} onClick={() => void saveAllowed(form.botId!, form.mousseBotId, form.allowed)}>
            Save
          </button>
          <button className="settings-btn" disabled={busy} onClick={() => setForm(null)}>
            Cancel
          </button>
        </div>
      )}
      {form && !form.botId && (
        <div className="group-bot-form" role="group" aria-label="Add your bot">
          <label>
            Your bot{' '}
            <select
              aria-label="Your bot"
              value={form.mousseBotId}
              onChange={(event) => setForm((f) => f && { ...f, mousseBotId: event.target.value })}
            >
              {localBots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          {people}
          <button
            className="settings-btn"
            disabled={busy || !!pending.current || !form.mousseBotId}
            onClick={() =>
              void run({ kind: 'add', opId: opId(), mousseBotId: form.mousseBotId, name: botName(form.mousseBotId), allowed: form.allowed })
            }
          >
            Add
          </button>
          <button className="settings-btn" disabled={busy || !!pending.current} onClick={() => setForm(null)}>
            Cancel
          </button>
        </div>
      )}
      {note && (
        <p role={note.alert ? 'alert' : 'status'}>
          {note.text}
          {pending.current && !note.alert && (
            <button className="settings-btn" disabled={busy} onClick={() => void checkAgain()}>
              Check again
            </button>
          )}
        </p>
      )}
      {!form && (
        <button
          className="settings-btn"
          disabled={busy || !localBots.length || !!pending.current}
          onClick={() => setForm({ mousseBotId: localBots[0]?.id ?? '', allowed: [group.myMemberId] })}
        >
          Add your bot
        </button>
      )}
    </SettingsGroup>
  )
}
