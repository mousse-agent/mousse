import { useEffect, useState } from 'react'
import {
  canApprove,
  normalizeName,
  useGroupsStore,
  validName,
  type GroupView,
  type PendingMemberBot
} from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { RosterAvatar } from './GroupEditors'

const HEX_ID = /^[a-f0-9]{32}$/
const HEX_PUBKEY = /^[a-f0-9]{130}$/

function errorText(error: unknown, fallback: string) {
  const code = (error as { code?: string } | null)?.code
  if (code === 'not_found') return 'This device does not hold the matching prepared bot key.'
  if (code === 'stale_revision') return 'Group changed. Try again.'
  if (code === 'access_denied') return 'You do not have permission for this action.'
  if (code === 'id_conflict') return 'That key is already used by another bot.'
  if (code === 'limit') return 'This Group’s server has no room for another bot.'
  return fallback
}

/**
 * Cross-member bot registration and owner approval in Group info.
 * Private-server Groups only; every action is gated on advertised capabilities (Rule 7).
 */
export function GroupMemberBotApproval({ view }: { view: GroupView }) {
  const { group } = view
  const { memberBots, memberBotNotices, online } = useGroupsStore()
  const notice = memberBotNotices.get(group.groupId)
  const hosted = !!group.hosted
  const isMod = canApprove(group)
  const others = group.members.filter((m) => m.memberId !== group.myMemberId)

  // Moderator state: "Add a member's bot"
  const [ownerId, setOwnerId] = useState(others[0]?.memberId ?? '')
  const [modBotName, setModBotName] = useState('')
  const [modPubKey, setModPubKey] = useState('')
  const [pendingBots, setPendingBots] = useState<PendingMemberBot[]>([])
  const [modBusy, setModBusy] = useState(false)
  const [modError, setModError] = useState<string | null>(null)

  // Owner state: "Prepare bot key" + "Approve bot"
  const [prepName, setPrepName] = useState('')
  const [preparedKey, setPreparedKey] = useState<string | null>(null)
  const [approveBotId, setApproveBotId] = useState('')
  const [approvePubKey, setApprovePubKey] = useState('')
  const [ownerBusy, setOwnerBusy] = useState(false)
  const [ownerError, setOwnerError] = useState<string | null>(null)

  useEffect(() => {
    if (!others.some((m) => m.memberId === ownerId)) {
      setOwnerId(others[0]?.memberId ?? '')
    }
  }, [group.groupId, group.revision, ownerId, others.length])

  useEffect(() => {
    if (hosted || !memberBots?.canPending || !isMod || !online) {
      setPendingBots([])
      return
    }
    let active = true
    void memberBots
      .pending(group.groupId)
      .then((rows) => {
        if (active) setPendingBots(rows)
      })
      .catch(() => {
        if (active) setPendingBots([])
      })
    return () => {
      active = false
    }
  }, [hosted, memberBots, isMod, online, group.groupId, group.revision])

  if (hosted || !memberBots) return null
  const showModerator = isMod && memberBots.canRegisterFor && others.length > 0
  const showOwner = memberBots.canPrepare || memberBots.canApproveBot
  if (!showModerator && !showOwner) return null

  const cleanModKey = modPubKey.trim().toLowerCase()
  const canSubmitRegister =
    online && !modBusy && !!ownerId && validName(modBotName, false) && HEX_PUBKEY.test(cleanModKey)

  const cleanApproveId = approveBotId.trim().toLowerCase()
  const cleanApproveKey = approvePubKey.trim().toLowerCase()
  const canSubmitApprove =
    online && !ownerBusy && HEX_ID.test(cleanApproveId) && HEX_PUBKEY.test(cleanApproveKey)

  async function onRegisterFor() {
    if (!memberBots || !canSubmitRegister) return
    setModBusy(true)
    setModError(null)
    try {
      await memberBots.registerFor(view, ownerId, normalizeName(modBotName), cleanModKey)
      setModBotName('')
      setModPubKey('')
    } catch (error) {
      setModError(errorText(error, 'Could not register bot. Try again.'))
    } finally {
      setModBusy(false)
    }
  }

  async function onRemovePending(botId: string) {
    if (!memberBots?.canRemove || modBusy || !online) return
    setModBusy(true)
    setModError(null)
    try {
      await memberBots.remove(view, botId)
    } catch (error) {
      setModError(errorText(error, 'Could not withdraw pending bot.'))
    } finally {
      setModBusy(false)
    }
  }

  async function onPrepareKey() {
    if (!memberBots || !online || ownerBusy || !validName(prepName, false)) return
    setOwnerBusy(true)
    setOwnerError(null)
    try {
      const res = await memberBots.prepare(group.groupId, normalizeName(prepName))
      setPreparedKey(res.publicKey)
      setApprovePubKey(res.publicKey)
    } catch (error) {
      setOwnerError(errorText(error, 'Could not generate bot key. Try again.'))
    } finally {
      setOwnerBusy(false)
    }
  }

  async function onApproveBot() {
    if (!memberBots || !canSubmitApprove) return
    setOwnerBusy(true)
    setOwnerError(null)
    try {
      await memberBots.approveBot(view, cleanApproveId, cleanApproveKey)
      setApproveBotId('')
      setApprovePubKey('')
      setPreparedKey(null)
      setPrepName('')
    } catch (error) {
      setOwnerError(errorText(error, 'Could not approve bot. Try again.'))
    } finally {
      setOwnerBusy(false)
    }
  }

  return (
    <>
      {showModerator && (
        <SettingsGroup title="Add a member's bot">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 12px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              Member
              <select
                aria-label="Bot owner"
                value={ownerId}
                disabled={modBusy || !online}
                onChange={(e) => setOwnerId(e.target.value)}
              >
                {others.map((m) => (
                  <option key={m.memberId} value={m.memberId}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              Bot name
              <input
                aria-label="Member bot name"
                value={modBotName}
                disabled={modBusy || !online}
                placeholder="Helper"
                onChange={(e) => setModBotName(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              Member&apos;s public key
              <input
                aria-label="Member bot public key"
                value={modPubKey}
                disabled={modBusy || !online}
                placeholder="130-character hex public key"
                onChange={(e) => setModPubKey(e.target.value)}
              />
            </label>
            <button
              className="settings-btn"
              disabled={!canSubmitRegister}
              onClick={() => void onRegisterFor()}
            >
              Register member&apos;s bot
            </button>
            {notice?.registeredBotId && (
              <p role="status" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                Registered pending bot ID: <code>{notice.registeredBotId}</code>
              </p>
            )}
            {modError && <p role="alert">{modError}</p>}
          </div>
          {pendingBots.map((b) => (
            <SettingsRow
              key={b.botId}
              leading={<RosterAvatar name={b.name} bot />}
              title={b.name}
              description={
                (group.members.find((m) => m.memberId === b.ownerMemberId)?.name ?? b.ownerMemberId) +
                ' · ' +
                b.botId
              }
              control={
                memberBots.canRemove ? (
                  <button
                    className="settings-btn"
                    disabled={modBusy || !online}
                    onClick={() => void onRemovePending(b.botId)}
                  >
                    Withdraw
                  </button>
                ) : (
                  'Pending'
                )
              }
            />
          ))}
        </SettingsGroup>
      )}
      {showOwner && (
        <SettingsGroup title="Approve bot">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 12px' }}>
            {memberBots.canPrepare && (
              <>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  Bot name to offer
                  <input
                    aria-label="Offer bot name"
                    value={prepName}
                    disabled={ownerBusy || !online}
                    placeholder="My Bot"
                    onChange={(e) => setPrepName(e.target.value)}
                  />
                </label>
                <button
                  className="settings-btn"
                  disabled={!online || ownerBusy || !validName(prepName, false)}
                  onClick={() => void onPrepareKey()}
                >
                  Generate bot key
                </button>
                {preparedKey && (
                  <p role="status" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                    Share public key with a moderator: <code>{preparedKey}</code>
                  </p>
                )}
              </>
            )}
            {memberBots.canApproveBot && (
              <>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  Pending bot ID
                  <input
                    aria-label="Approve bot ID"
                    value={approveBotId}
                    disabled={ownerBusy || !online}
                    placeholder="32-character hex bot ID"
                    onChange={(e) => setApproveBotId(e.target.value)}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  Prepared public key
                  <input
                    aria-label="Approve bot public key"
                    value={approvePubKey}
                    disabled={ownerBusy || !online}
                    placeholder="130-character hex public key"
                    onChange={(e) => setApprovePubKey(e.target.value)}
                  />
                </label>
                <button
                  className="settings-btn"
                  disabled={!canSubmitApprove}
                  onClick={() => void onApproveBot()}
                >
                  Approve bot
                </button>
              </>
            )}
            {notice?.approvedNotice && <p role="status">{notice.approvedNotice}</p>}
            {ownerError && <p role="alert">{ownerError}</p>}
          </div>
        </SettingsGroup>
      )}
    </>
  )
}
