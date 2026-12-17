import { CircleAlert, CircleCheck, X } from '../../lib/icons'
import { UNKNOWN_COMPUTER_NAME, useComputer } from '../../lib/computers'
import { useAppStore } from '../../stores/appStore'
import type { AttachedTabActivity } from '../../../shared/browser/attached'
import type { InAppBrowserState } from '../../../shared/browser/inApp'
import { MousseLogoOutline } from '../MousseLogoOutline'
import { BrowserTakeOverToggle } from './BrowserTakeOverToggle'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'

export const DEVICE_PRESETS = [
  { id: 'responsive', label: 'Responsive', width: null },
  { id: 'iphone-14', label: 'iPhone 14', width: 390 },
  { id: 'pixel-7', label: 'Pixel 7', width: 412 },
  { id: 'ipad', label: 'iPad', width: 768 },
  { id: 'desktop', label: 'Desktop', width: 1280 }
] as const

/** The viewport width beside the device select: "390 px", or "Auto" when the page fills the panel. */
export function deviceWidthLabel(presetId: string): string {
  const width = DEVICE_PRESETS.find((preset) => preset.id === presetId)?.width
  return width ? `${width} px` : 'Auto'
}

/** Who is using the active tab, for the toolbar: idle shows nothing. */
export function browserTabActivity(state: Pick<InAppBrowserState, 'activity' | 'owner'> | undefined): AttachedTabActivity {
  if (state?.owner === 'disconnected') return 'idle'
  return state?.activity ?? 'idle'
}

const ACTIVITY_TEXT: Record<Exclude<AttachedTabActivity, 'idle'>, string> = {
  'agent-busy': 'Agent is acting in this tab',
  'agent-waiting': 'Agent waiting to use this tab',
  'user-active': 'You’re using this tab',
  'waiting-human': 'The agent handed this tab to you'
}

/** Whether the person has an in-app tab: they use it (or took it over), the agent waits for them, or it handed it to them. */
export function browserTabHeld(activity: AttachedTabActivity): boolean {
  return activity === 'user-active' || activity === 'agent-waiting' || activity === 'waiting-human'
}

/**
 * Who has the active tab, beside the address bar, while an agent's session is on it: the take-over toggle, with what
 * changes said to screen readers. The agent has it (idle, or one of its steps running): a press takes it over until the
 * person hands it back. The person has it (using it, the agent waiting for them, or handed it): a press hands it back.
 * Using the page still takes it for a few seconds by itself, as before.
 */
export function BrowserActivityIndicator({ activity, busy, onTakeOver, onHandBack }: {
  activity: AttachedTabActivity
  busy: boolean
  onTakeOver: () => void
  onHandBack: () => void
}) {
  const held = browserTabHeld(activity)
  const text = activity === 'idle' ? '' : ACTIVITY_TEXT[activity]
  const action = held ? 'Hand back to the agent' : 'Take over from the agent'
  return (
    <div className={`browser-activity browser-activity-${activity}`} data-state={activity}>
      <span className="sr-only" role="status">{text}</span>
      <BrowserTakeOverToggle held={held} busy={busy} user="the agent" waiting={activity === 'agent-waiting' || activity === 'waiting-human'}
        title={text ? `${text} · ${action}` : action} onToggle={held ? onHandBack : onTakeOver} />
    </div>
  )
}

export interface BrowserNoticeState {
  kind: 'done' | 'error'
  text: string
  /** The raw error, shown as the tooltip. */
  detail?: string
}

/** The result of the last browser action (cleared cookies, a failed request), shown under the toolbar. */
export function BrowserNotice({ notice, onDismiss }: { notice: BrowserNoticeState; onDismiss: () => void }) {
  const error = notice.kind === 'error'
  return (
    <div className={`browser-notice browser-notice-${notice.kind}`} role={error ? 'alert' : 'status'}>
      {error ? <CircleAlert size={14} aria-hidden="true" /> : <CircleCheck size={14} aria-hidden="true" />}
      <span className="browser-notice-text" title={notice.detail}>{notice.text}</span>
      <button type="button" className="browser-toolbar-btn" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
        <X size={14} />
      </button>
    </div>
  )
}

export function BrowserDeviceToolbar({ presetId, onChange }: { presetId: string; onChange: (presetId: string) => void }) {
  return (
    <div className="browser-device-toolbar">
      <Select
        size="small"
        ariaLabel="Device"
        value={presetId}
        onChange={onChange}
        options={DEVICE_PRESETS.map((preset) => ({ value: preset.id, label: preset.label }))}
      />
      <span>{deviceWidthLabel(presetId)}</span>
    </div>
  )
}

/**
 * The app-owned page a new tab shows. It sits over the hidden blank webview and uses the app
 * theme; visited sites keep their own appearance. The Browser is this computer's for every thread: in a thread of
 * another computer the page also says where that thread's agent browses, since its pages never show here.
 */
export function BrowserStartPage() {
  const node = useAppStore((state) => state.threads.find((thread) => thread.id === state.activeThreadId)?.node)
  const computer = useComputer(node)
  return (
    <div className="browser-blank">
      <MousseLogoOutline className="browser-blank-logo" />
      <div className="browser-blank-text">
        <p className="browser-blank-copy">Enter an address above</p>
        {node && <p className="browser-blank-copy">The agent’s browser runs on {computer?.name ?? UNKNOWN_COMPUTER_NAME}</p>}
      </div>
    </div>
  )
}

export function ClearCookiesDialog({ open, onCancel, onConfirm }: { open: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Modal
      open={open}
      title="Clear browser cookies?"
      onClose={onCancel}
      footer={<>
        <button type="button" className="settings-btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="settings-btn danger" onClick={onConfirm}>Clear cookies</button>
      </>}
    >
      <p className="settings-muted">You’ll be signed out of every site.</p>
    </Modal>
  )
}
