import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canApprove,
  normalizeName,
  refusal,
  settled,
  useGroupsStore,
  validName,
  type GroupView,
  type PendingMemberBot
} from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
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
 * Bots waiting for their owner's approval, which a moderator can withdraw, whether or not this client still registers
 * bots. An approval changes the Group's revision, so a row and its confirmation keep the details they were read with:
 * a bot approved meanwhile is refused as changed, never removed as a waiting one.
 */
function PendingBots({ view }: { view: GroupView }) {
  const { group } = view
  const { memberBots, online } = useGroupsStore()
  // Their IDs matter only while one is still registered here and approved by its owner.
  const registers = !!memberBots?.canRegisterFor
  const offered =
    !!memberBots?.canPending &&
    (memberBots.canRemove || registers) &&
    !group.hosted &&
    canApprove(group)
  const [read, setRead] = useState<{ view: GroupView; bots: PendingMemberBot[] } | null>(null)
  const [asked, setAsked] = useState<{ view: GroupView; bot: PendingMemberBot } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; final: boolean } | null>(null)

  useEffect(() => {
    if (!offered || !online) return setRead(null)
    let active = true
    void memberBots.pending(view.group.groupId).then(
      (bots) => active && setRead({ view, bots }),
      () => active && setRead(null)
    )
    return () => {
      active = false
    }
  }, [offered, memberBots, online, view])

  if (!offered) return null
  const bots = read?.view.group.groupId === group.groupId ? read.bots : []
  const open = asked?.view.group.groupId === group.groupId ? asked : null

  async function withdraw() {
    if (!open || !memberBots || busy || !online) return
    setBusy(true)
    setError(null)
    try {
      await memberBots.remove(open.view, open.bot.botId)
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
              description={
                (group.members.find((m) => m.memberId === bot.ownerMemberId)?.name ??
                  bot.ownerMemberId) + (registers ? ' · ' + bot.botId : '')
              }
              control={
                memberBots.canRemove && (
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
                )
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

/**
 * Cross-member bot registration and owner approval in Group info.
 * Private-server Groups only; every action is gated on advertised capabilities (Rule 7).
 */
export function GroupMemberBotApproval({ view }: { view: GroupView }) {
  const { group } = view
  const { memberBots, memberBotNotices, online } = useGroupsStore()
  const notice = memberBotNotices.get(group.groupId)
  const hosted = !!group.hosted
  const others = group.members.filter((m) => m.memberId !== group.myMemberId)

  // Moderator state: "Add a member's bot"
  const [ownerId, setOwnerId] = useState(others[0]?.memberId ?? '')
  const [modBotName, setModBotName] = useState('')
  const [modPubKey, setModPubKey] = useState('')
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

  if (hosted || !memberBots) return null
  const showModerator = canApprove(group) && memberBots.canRegisterFor && others.length > 0
  const showOwner = memberBots.canPrepare || memberBots.canApproveBot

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
      <PendingBots view={view} />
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
