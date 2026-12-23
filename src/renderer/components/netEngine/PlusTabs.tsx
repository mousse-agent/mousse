import { useState, type ReactNode } from 'react'
import type { NetEnginePlus, NetEngineStatus } from '../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { formatBytes } from '../../../shared/storage'
import { AlertTriangle, ArrowUpRight, ChevronRight, RefreshCw } from '../../lib/icons'
import { retryPlusPictures } from '../profiles/PlusAvatar'
import { Switch } from '../settings/SettingsRow'
import { HiddenEmail } from '../ui/HiddenEmail'
import { DeviceIcon } from './page/marks'
import { deliberate, IconButton } from './page/parts'
import { PlusPicturePicker } from './PlusPicturePicker'
import { planLine, plusDevices, plusNotices, plusUse, usageReset, percentUsed, USAGE_WARN_SHARE } from './plusRows'
import { PlusUsername } from './PlusUsername'
import { openPlusDashboard, openPlusDevices } from './usePlusAccount'

export type PlusTab = 'usage' | 'devices' | 'profile' | 'account'

/** What the window's pages need of the account: its state, and a way to change it. */
export interface PlusApi {
  status: NetEngineStatus
  plus: NetEnginePlus
  busy: boolean
  call: (method: PlatformRequestMethod, params?: Record<string, unknown>) => Promise<unknown>
  read: () => void
}

/** One row of a page: what it is, a line about it, and its control. */
const Row = ({ icon, title, text, children }: { icon?: ReactNode; title: string; text?: ReactNode; children?: ReactNode }) => (
  <div className="plus-row">
    {icon}
    <span className="plus-row-text">
      <b title={title}>{title}</b>
      {text && <small>{text}</small>}
    </span>
    {children}
  </div>
)

const OnWebsite = ({ children, onClick }: { children: string; onClick: () => void }) => (
  <button type="button" className="settings-btn" title="On the Mousse website" onClick={onClick}>
    {children} <ArrowUpRight size={13} aria-hidden="true" />
  </button>
)

/** What this month's allowances of the Mousse relay went to. */
export function UsagePage({ plus }: PlusApi) {
  const use = plusUse(plus)
  if (!use.length) return <p className="plus-note">Mousse ID hasn’t said how much is used yet.</p>
  return (
    <>
      {use.map(({ id, name, used, total, share }) => (
        <Row key={id} title={name} text={`${formatBytes(used)} of ${formatBytes(total)}`}>
          <span className={`plus-meter${share >= USAGE_WARN_SHARE ? ' warn' : ''}`} aria-hidden="true">
            {share > 0 && <i style={{ width: `${share * 100}%` }} />}
          </span>
          <span className="plus-number">{percentUsed(share)}</span>
        </Row>
      ))}
      {plusNotices(plus).map((notice) => (
        <p key={notice.line} className="plus-note dp-warn" role="status" title={notice.detail}>
          <AlertTriangle size={12} aria-hidden="true" /> {notice.line}
        </p>
      ))}
      <p className="plus-note">{[usageReset(plus), 'Only data that goes through the Mousse relay counts.'].filter(Boolean).join(' ')}</p>
    </>
  )
}

/** The account's devices, and how they link up. Taking one off the account is done on the website. */
export function DevicesPage({ status, plus, busy, call }: PlusApi) {
  const [advanced, setAdvanced] = useState(false)
  const devices = plusDevices(status)
  const { automaticComputers } = status
  const acceptShared = status.account?.acceptShared
  return (
    <>
      <div className="plus-list">
        <Row icon={<DeviceIcon phone={false} size={16} />} title="This computer" />
        {devices.map((device) => (
          <Row
            key={device.id}
            icon={<DeviceIcon phone={device.phone} size={16} />}
            title={device.name}
            text={device.online === undefined ? 'Not linked to this computer' : device.online ? undefined : 'Offline'}
          />
        ))}
      </div>
      <div className="plus-row plus-row-foot">
        {(automaticComputers !== undefined || acceptShared !== undefined) && (
          <button type="button" className="dp-text plus-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
            <ChevronRight size={13} aria-hidden="true" /> Advanced
          </button>
        )}
        <OnWebsite onClick={() => openPlusDevices(plus)}>Unlink a device</OnWebsite>
      </div>
      {advanced && automaticComputers !== undefined && (
        <Row title="My computers connect by themselves" text={automaticComputers ? 'New ones can work on threads here' : 'Only threads of computers you paired or turned on show here'}>
          <Switch
            checked={automaticComputers}
            label="My computers connect by themselves"
            disabled={busy}
            onChange={(on) => void call('netEngine.account.automaticComputers', { on })}
          />
        </Row>
      )}
      {advanced && acceptShared !== undefined && (
        <Row title="One yes for a phone counts everywhere" text="Say yes on one computer, the rest accept it too">
          <Switch
            checked={acceptShared}
            label="One yes for a phone counts everywhere"
            disabled={busy}
            onChange={(on) => void call('netEngine.account.acceptShared', { on })}
          />
        </Row>
      )}
    </>
  )
}

export const ProfilePage = ({ plus, read }: PlusApi) =>
  plus.profile ? (
    <>
      <PlusPicturePicker profile={plus.profile} read={read} />
      <PlusUsername username={plus.profile.username ?? ''} read={read} />
    </>
  ) : null

/** The plan, the email, what only the website changes, and signing out. */
export function AccountPage({ status, plus, busy, call, onSignOut }: PlusApi & { onSignOut: () => void }) {
  const [sure, setSure] = useState(false)
  const byId = status.devices.filter((device) => device.fromAccount || device.automaticComputer).length
  return (
    <>
      <Row title="Plan" text={planLine(plus)}>
        <IconButton
          label="Refresh"
          disabled={busy}
          onClick={() => {
            // A picture that failed to load tries again too, here and in the footer.
            retryPlusPictures()
            void call('netEngine.plus.refresh')
          }}
        >
          <RefreshCw size={14} />
        </IconButton>
        <OnWebsite onClick={() => openPlusDashboard(plus, '/plan')}>Manage plan</OnWebsite>
      </Row>
      {plus.linkedAccount && (
        <Row title="Email">
          <span data-plus-account="">
            <HiddenEmail key={plus.linkedAccount} email={plus.linkedAccount} />
          </span>
        </Row>
      )}
      <Row title="Password, sessions and history">
        <OnWebsite onClick={() => openPlusDashboard(plus, '/account')}>Open</OnWebsite>
      </Row>
      <div className={`plus-row plus-ask${sure ? ' on' : ''}`} data-move="plus-sign-out">
        <span className="plus-row-text">
          <b>{sure ? 'Sign out?' : 'Sign out'}</b>
          <small>
            {!sure
              ? 'Only on this computer'
              : byId > 0
                ? `${byId === 1 ? 'The device' : `The ${byId} devices`} your Mousse ID linked ${byId === 1 ? 'goes' : 'go'} from here until you sign in again.`
                : 'Devices you paired yourself stay.'}
          </small>
        </span>
        <span className="dp-actions">
          {sure && (
            <button type="button" className="settings-btn" onClick={() => setSure(false)}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className={`settings-btn${sure ? ' danger-fill' : ''}`}
            data-move="plus-sign-out-button"
            disabled={busy}
            onClick={sure ? deliberate(onSignOut) : () => setSure(true)}
          >
            Sign out
          </button>
        </span>
      </div>
    </>
  )
}
