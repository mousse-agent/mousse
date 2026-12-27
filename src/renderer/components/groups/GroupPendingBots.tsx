import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canApprove,
  refusal,
  settled,
  useGroupsStore,
  type GroupView,
  type PendingMemberBot
} from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { RosterAvatar } from './GroupEditors'

/**
 * Bots waiting for their owner's approval, which a moderator can withdraw. An older Mousse can still approve one. That
 * changes the Group's revision, so a row and its confirmation keep the details they were read with: a bot approved
 * meanwhile is refused as changed, never removed as a waiting one.
 */
export function GroupPendingBots({ view }: { view: GroupView }) {
  const { group } = view
  const { pendingBots, online } = useGroupsStore()
  const offered = !!pendingBots?.canRemove && !group.hosted && canApprove(group)
  const [read, setRead] = useState<{ view: GroupView; bots: PendingMemberBot[] } | null>(null)
  const [asked, setAsked] = useState<{ view: GroupView; bot: PendingMemberBot } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; final: boolean } | null>(null)

  useEffect(() => {
    if (!offered || !online) return setRead(null)
    let active = true
    void pendingBots.list(view.group.groupId).then(
      (bots) => active && setRead({ view, bots }),
      () => active && setRead(null)
    )
    return () => {
      active = false
    }
  }, [offered, pendingBots, online, view])

  if (!offered) return null
  const bots = read?.view.group.groupId === group.groupId ? read.bots : []
  const open = asked?.view.group.groupId === group.groupId ? asked : null

  async function withdraw() {
    if (!open || !pendingBots || busy || !online) return
    setBusy(true)
    setError(null)
    try {
      await pendingBots.remove(open.view, open.bot.botId)
      setAsked(null)
    } catch (failed) {
      const code = (failed as { code?: string } | null)?.code
      const final = settled(code)
      setError({
        final,
        text:
          final || code === 'update_required'
            ? refusal(code)
            : "Can't confirm yet. Check again in a moment."
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {!!bots.length && (
        <SettingsGroup title={'Bots waiting for approval · ' + bots.length}>
          {bots.map((bot) => (
            <SettingsRow
              key={bot.botId}
              leading={<RosterAvatar name={bot.name} bot />}
              title={bot.name}
              description={group.members.find((m) => m.memberId === bot.ownerMemberId)?.name ?? bot.ownerMemberId}
              control={
                <button
                  type="button"
                  className="settings-btn"
                  aria-label={'Withdraw ' + bot.name}
                  disabled={busy || !online || read?.view !== view}
                  onClick={() => {
                    setError(null)
                    setAsked({ view, bot })
                  }}
                >
                  Withdraw
                </button>
              }
            />
          ))}
        </SettingsGroup>
      )}
      {open &&
        createPortal(
          <Modal
            open
            title={'Withdraw ' + open.bot.name + '?'}
            className="group-dialog settings-scope"
            closeDisabled={busy}
            onClose={() => {
              if (!busy) setAsked(null)
            }}
            footer={
              !error?.final && (
                <button
                  type="button"
                  className="settings-btn danger"
                  disabled={busy || !online}
                  onClick={() => void withdraw()}
                >
                  Withdraw
                </button>
              )
            }
          >
            <p>Its owner will not be able to approve it for {group.name}.</p>
            {error && <p role="alert">{error.text}</p>}
          </Modal>,
          document.body
        )}
    </>
  )
}
