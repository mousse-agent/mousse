import { useEffect, useState } from 'react'
import { accessPreset, type AccessPresetFields } from '../../../shared/net/accessPresets'
import { Smartphone } from '../../lib/icons'
import { formatAgo } from '../../lib/formatAgo'
import type { NetEngineAccountPhone, NetEngineStatus } from '../../../shared/netEngine/local'
import { accountPhonesShown, isNewPhone, LEVEL_NAMES, platformLabel } from './accountPhones'
import { tellAccountPhones } from '../../lib/accountPhoneNotices'
import { errorText } from '../devices/useDaemonCall'
import { Segmented, SettingsGroup, SettingsRow, Switch, type SegmentedOption } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { defaultLevel, LevelPicker } from './AllowPrompt'
import { openPlusDashboard } from './usePlusAccount'
import { dismissAccountAnswerNotice, useAccountAnswerNotices } from './accountAnswerNotices'

/** Why an allowed phone has no Remove here. */
const MANAGED_LINE = 'To remove a phone, remove it from your Mousse ID account in the dashboard.'

/** An allowed phone's level, changed on its row: the presets Allow offers. */
const LEVEL_OPTIONS: ReadonlyArray<SegmentedOption<'view' | 'work' | 'full'>> = [
  { value: 'view', label: 'View', title: 'View and chat: reads threads, uses bots.' },
  { value: 'work', label: 'Work', title: 'Work on threads: works on threads, no shell.' },
  { value: 'full', label: 'Full', title: 'Full control: full access, terminals, editor.' }
]

/** The row's second line: platform, its level here or that it waits for Allow, and when it was last seen. */
function phoneLine(phone: NetEngineAccountPhone, now: number, auto: boolean): string {
  const parts = [platformLabel(phone.platform)].filter(Boolean)
  // An allowed phone's level shows in its control; one let in without asking has the setting's.
  if (phone.waiting) parts.push('Waiting for Allow')
  else if (phone.level && auto) parts.push('Set by Let phones in without asking')
  if (phone.lastSeenAt !== undefined) {
    const ago = formatAgo(phone.lastSeenAt, now)
    if (ago) parts.push(ago === 'just now' ? 'Seen just now' : `Seen ${ago}`)
  }
  return parts.join(' · ')
}

/** Ticks once a minute, for "Seen 5m ago" and the New mark. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/**
 * Phones on your account, after the Mousse Plus card in Settings → Devices (account trust §8.3 and §15): each phone
 * signed in to this computer's Mousse ID account, with the level it was allowed at here, or "Waiting for Allow" and
 * Allow…, which opens its card again. Under them, "Let phones on my Mousse ID account in without asking" (off by
 * default; turning it on asks for the level). Hidden when networking is off, Plus is not linked, or the helper has no
 * account access.
 */
export function EngineAccountPhonesGroup({ status, read }: { status: NetEngineStatus; read?: () => void }) {
  const now = useMinute()
  const account = accountPhonesShown(status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const notices = useAccountAnswerNotices((state) => state.notices)
  const [picking, setPicking] = useState<AccessPresetFields>()
  /** A failed Turn on, shown in its dialog. */
  const [pickError, setPickError] = useState('')
  const call = async (
    method: 'netEngine.account.reopen' | 'netEngine.account.autoAllow' | 'netEngine.account.setLevel',
    params: Record<string, unknown>,
    fail: (text: string) => void = setError
  ) => {
    setBusy(true)
    setError('')
    setPickError('')
    try {
      await window.mousse.platformRequest.request(method, params)
      return true
    } catch (cause) {
      fail(errorText(cause))
      return false
    } finally {
      setBusy(false)
      read?.()
    }
  }
  // The window tells each new phone once wherever it is; with Devices open, from here too.
  useEffect(() => tellAccountPhones(status), [status])
  if (!account) return null
  return (
    <SettingsGroup
      title="Phones on your account"
      anchor="devices-account-phones"
      className="devices-group engine-account-phones"
    >
      {account.phones.length === 0 ? (
        <SettingsRow description="Phones signed in to the same Mousse ID account show up here." />
      ) : (
        account.phones.map((phone) => (
          <SettingsRow
            key={phone.id}
            leading={<Smartphone size={18} aria-hidden="true" />}
            title={
              <>
                {phone.name}
                {isNewPhone(phone, now) && <span className="engine-account-new">New</span>}
              </>
            }
            description={phoneLine(phone, now, !!account.autoAllow) || undefined}
            control={
              phone.waiting ? (
                <button
                  type="button"
                  className="settings-btn"
                  disabled={busy}
                  onClick={() => void call('netEngine.account.reopen', { request: phone.waiting })}
                >
                  Allow…
                </button>
              ) : phone.level && account.autoAllow ? (
                // Let in by "without asking": the helper keeps the setting's level and refuses another here.
                <span className="settings-muted" title="Set by Let phones in without asking">
                  {LEVEL_NAMES[phone.level]}
                </span>
              ) : phone.level ? (
                <Segmented
                  value={phone.level}
                  options={LEVEL_OPTIONS}
                  disabled={busy}
                  ariaLabel={`Access for ${phone.name}`}
                  onChange={(level) =>
                    void call('netEngine.account.setLevel', { id: phone.id, access: { ...accessPreset(level).fields } })
                  }
                />
              ) : undefined
            }
          />
        ))
      )}
      {account.phones.some((phone) => phone.level) && (
        // An allowed phone is removed from the account, not here: the helper refuses Remove and has no Block for it.
        <SettingsRow
          description={MANAGED_LINE}
          control={
            <button type="button" className="settings-btn" onClick={openPlusDashboard}>
              Remove from your account in the dashboard
            </button>
          }
        />
      )}
      {account.autoAllow !== undefined && (
        <SettingsRow
          title="Let phones on my Mousse ID account in without asking"
          description={
            account.autoAllow
              ? `They get ${LEVEL_NAMES[account.autoAllow === 'owner' ? 'full' : account.autoAllow === 'view' ? 'view' : 'work']}.`
              : undefined
          }
          control={
            <Switch
              checked={!!account.autoAllow}
              label="Let phones on my Mousse ID account in without asking"
              disabled={busy}
              onChange={(on) => (on ? setPicking(defaultLevel()) : void call('netEngine.account.autoAllow', { access: null }))}
            />
          }
        />
      )}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
      {notices.map((notice) => (
        <SettingsRow
          key={notice.request}
          className="engine-account-notice"
          title={notice.name}
          description={<span role="alert" className="engine-account-notice-text">{notice.text}</span>}
          control={
            <button type="button" className="settings-btn" onClick={() => dismissAccountAnswerNotice(notice.request)}>
              Dismiss
            </button>
          }
        />
      ))}
      {picking && (
        <Modal
          open
          title="What may these phones do here?"
          onClose={() => {
            setPicking(undefined)
            setPickError('')
          }}
        >
          <LevelPicker fields={picking} onChange={setPicking} busy={busy} presetsOnly />
          <p className="engine-hint">Every phone gets this level. Change one phone's level on its row.</p>
          {pickError && (
            <p role="alert" className="chat-error">
              {pickError}
            </p>
          )}
          <div className="devices-dialog-actions">
            <button type="button" className="settings-btn" disabled={busy} onClick={() => (setPicking(undefined), setPickError(""))}>
              Cancel
            </button>
            <button
              type="button"
              className="settings-btn ui-btn-primary"
              disabled={busy}
              onClick={() =>
                void call('netEngine.account.autoAllow', { access: picking }, setPickError).then(
                  (done) => done && setPicking(undefined)
                )
              }
            >
              Turn on
            </button>
          </div>
        </Modal>
      )}
    </SettingsGroup>
  )
}
