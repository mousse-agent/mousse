import { useCallback, useEffect, useState } from 'react'
import type { GroupBotBindingRecord } from '../../../shared/groups'
import { useGroupsStore, type GroupBotWrite, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { RosterAvatar } from './GroupEditors'

type Request = (method: string, input: unknown) => Promise<unknown>
const defaultRequest: Request = (method, input) => window.mousse.platformRequest.request(method as never, input as never)
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
/** Outcomes that may have committed: the same opId is read back, never sent again. */
const UNCERTAIN = new Set(['uncertain', 'unavailable', 'offline', 'timeout', 'service_timeout', 'service_connection_lost'])
const opId = () => 'bot-' + crypto.randomUUID().replaceAll('-', '')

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
  request = defaultRequest
}: {
  view: GroupView
  localBots: readonly { id: string; name: string }[]
  onChanged: () => void
  request?: Request
}) {
  const { group } = view
  // The Group's bots that are yours; the binding says which of this computer's bots answers for each.
  const runs = group.bots.filter((b) => b.ownerMemberId === group.myMemberId)
  const [bindings, setBindings] = useState<GroupBotBindingRecord[]>([])
  const [form, setForm] = useState<{ mousseBotId: string; allowed: string[]; botId?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const write = useGroupsStore((s) => s.botWrites.get(group.groupId))
  const freeze = (next: GroupBotWrite | null) => useGroupsStore.getState().setBotWrite(group.groupId, next)

  const load = useCallback(async () => {
    const bound = (await request('groups.bots.bindings.list', {})) as { bindings: GroupBotBindingRecord[] }
    setBindings(bound.bindings.filter((b) => b.groupId === group.groupId))
  }, [group.groupId, request])
  useEffect(() => {
    void load().catch(() => setAlert('Could not read your bots here.'))
  }, [load])

  const nameOf = (memberId: string) => {
    const member = group.members.find((m) => m.memberId === memberId)
    return member ? member.name + (memberId === group.myMemberId ? ' (you)' : '') : 'Someone'
  }
  const botName = (mousseBotId: string) => localBots.find((b) => b.id === mousseBotId)?.name ?? 'a bot of yours'

  async function finish(done: GroupBotWrite, botId?: string) {
    if (done.kind === 'add' && botId)
      await request('groups.bots.bindings.set', { groupId: group.groupId, botId, mousseBotId: done.mousseBotId, allowed: done.allowed })
    if (done.kind === 'remove') await request('groups.bots.bindings.remove', { groupId: group.groupId, botId: done.botId })
    freeze(null)
    setForm(null)
    setAlert(null)
    await load()
    onChanged()
  }

  // A refusal is final: the write is forgotten. Anything that may have committed stays frozen.
  function settle(error: unknown) {
    if (UNCERTAIN.has(codeOf(error) ?? '')) return
    freeze(null)
    setAlert(codeOf(error) === 'stale_revision' ? 'The Group changed. Try again.' : 'That didn’t work. Try again.')
  }

  async function run(next: GroupBotWrite) {
    freeze(next)
    setBusy(true)
    setAlert(null)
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
      settle(error)
    } finally {
      setBusy(false)
    }
  }

  async function checkAgain() {
    if (!write) return
    setBusy(true)
    try {
      const status = (await request('groups.commands.status', { groupId: group.groupId, opId: write.opId })) as {
        result: { botId?: string }
      }
      await finish(write, status.result.botId)
    } catch (error) {
      // Only an explicit "never journaled" settles it as not done. A denied lookup is not proof: it stays frozen.
      if (codeOf(error) === 'unknown_operation') {
        freeze(null)
        setAlert(write.kind === 'add' ? 'It wasn’t added. Try again.' : 'It wasn’t removed. Try again.')
      }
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
      setAlert('Could not save who can mention it.')
    } finally {
      setBusy(false)
    }
  }

  const order = (memberId: string) => group.members.findIndex((m) => m.memberId === memberId)
  function toggle(memberId: string, on: boolean) {
    setForm((f) => f && { ...f, allowed: on ? [...f.allowed, memberId].sort((a, b) => order(a) - order(b)) : f.allowed.filter((m) => m !== memberId) })
  }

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
                  disabled={busy || !!write}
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
            disabled={busy || !!write || !form.mousseBotId}
            onClick={() =>
              void run({ kind: 'add', opId: opId(), mousseBotId: form.mousseBotId, name: botName(form.mousseBotId), allowed: form.allowed })
            }
          >
            Add
          </button>
          <button className="settings-btn" disabled={busy || !!write} onClick={() => setForm(null)}>
            Cancel
          </button>
        </div>
      )}
      {write && !busy && (
        <p role="status">
          Can&apos;t confirm yet that {write.name} was {write.kind === 'add' ? 'added' : 'removed'}. Check again in a moment.
          <button className="settings-btn" onClick={() => void checkAgain()}>
            Check again
          </button>
        </p>
      )}
      {alert && <p role="alert">{alert}</p>}
      {!form && (
        <button
          className="settings-btn"
          disabled={busy || !localBots.length || !!write}
          onClick={() => setForm({ mousseBotId: localBots[0]?.id ?? '', allowed: [group.myMemberId] })}
        >
          Add your bot
        </button>
      )}
    </SettingsGroup>
  )
}
