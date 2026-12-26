import { useEffect, useState, type ReactNode } from 'react'
import {
  describeActivityEntry,
  describeDeviceActivity,
  formatBytes,
  type DeviceActivity,
  type DeviceRulesCleared,
  type DeviceRuleView
} from '../../../../shared/bridge/deviceActivity'
import { formatAgo } from '../../../lib/formatAgo'
import { Copy, X } from '../../../lib/icons'
import { askPeople } from '../../../lib/people'
import { isThreadShownOrOpening, openThread } from '../../../lib/openThread'
import { useAppStore } from '../../../stores/appStore'
import { reportError, useBugReportStore } from '../../../stores/bugReportStore'
import { Switch } from '../../settings/SettingsRow'
import { DelayedLoader } from '../../ui/DelayedLoader'
import type { DeviceView } from './deviceView'
import { connectionReport, diagnosis, publicReport } from './diagnostics'
import { usePage } from './pageApi'
import { IconButton, TextButton } from './parts'

function Panel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <section className="dp-panel" aria-label={title}>
      <div className="dp-panel-head">
        <b>{title}</b>
        <IconButton label="Close" onClick={onClose}>
          <X size={14} />
        </IconButton>
      </div>
      {children}
    </section>
  )
}

const REFRESH_MS = 10_000

/** The answer with the times shown from it moved from the clock of the computer that gave it to this one's. */
const onThisClock = (activity: DeviceActivity, now: number): DeviceActivity => ({
  ...activity,
  entries: activity.entries.map((entry) => ({ ...entry, at: entry.at + now - activity.now }))
})

/**
 * What somebody's devices did lately on the computer whose page this is, in one line and in a list, and what they may run
 * there without asking. Another computer is asked when this opens, not again and again.
 */
export function Activity({ person, devices }: { person: string; /** How many they have: with more than one, each entry says which. */ devices: number }) {
  const page = usePage()
  const { node, at } = page.place
  const place = node ? page.place : undefined
  const mayClear = page.can('people.clearRules')
  const [activity, setActivity] = useState<DeviceActivity | null>()
  const [listed, setListed] = useState(false)
  useEffect(() => {
    let live = true
    const read = () =>
      void askPeople<DeviceActivity>('people.activity', { ...(node ? { node } : {}), person })
        .catch(() => undefined)
        .then((value) => live && setActivity((held) => (value && onThisClock(value, Date.now())) ?? held ?? null))
    read()
    const timer = node ? undefined : setInterval(read, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [node, person])
  const clear = async (rule?: DeviceRuleView) => {
    const answer = (await page.act('people.clearRules', {
      ...(node ? { node } : {}),
      person,
      ...(rule ? { threadId: rule.threadId, ruleId: rule.rule.id } : {})
    })) as DeviceRulesCleared | undefined
    if (answer?.rules) setActivity((held) => held && { ...held, rules: answer.rules })
  }
  const show = (threadId: string) =>
    void openThread(threadId).then(() => {
      if (isThreadShownOrOpening(threadId)) useAppStore.getState().setSettingsOpen(false)
    })
  if (activity === undefined) return <DelayedLoader size="small" label={`Reading what was done ${at}`} />
  if (!activity) return <p className="dp-muted">What was done {at} can’t be read right now.</p>
  const did = describeDeviceActivity(activity.counts, place)
  const extra = [
    activity.uncertain ? `${activity.uncertain} may not have finished` : '',
    activity.refused ? `${activity.refused} refused` : '',
    activity.reads.calls ? `${formatBytes(activity.reads.bytes)} read` : ''
  ].filter(Boolean)
  const more = activity.entries.length > 0 || activity.rules.length > 0
  return (
    <>
      <p className="dp-muted">
        Last 7 days: {did || `nothing changed ${at}`}
        {extra.length ? ` (${extra.join(', ')})` : ''}
        {more && (
          <TextButton onClick={() => setListed(!listed)}>
            {listed ? 'Hide' : 'Show'}
          </TextButton>
        )}
      </p>
      {listed && activity.entries.length > 0 && (
        <ul className="dp-activity">
          {activity.entries.map((entry, index) => (
            <li key={`${entry.at}-${entry.method}-${index}`} className={entry.kind === 'refused' ? 'refused' : undefined}>
              <span className="dp-muted">{formatAgo(entry.at, Date.now())}</span>
              <span>
                {describeActivityEntry(entry, place)}
                {entry.actor === 'agent' && ' by an agent'}
                {entry.thread && (
                  <>
                    {' in '}
                    <ThreadName id={entry.thread.id} name={entry.thread.name} onOpen={show} />
                  </>
                )}
                {entry.project?.name && `, project ${entry.project.name}`}
                {devices > 1 && <span className="dp-muted"> · {entry.device}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {listed && activity.rules.length > 0 && (
        <div className="dp-rules">
          <div className="dp-panel-head">
            <b>Runs without asking</b>
            {mayClear && (
              <TextButton disabled={page.busy} title="It asks again next time" onClick={() => void clear()}>
                Clear all
              </TextButton>
            )}
          </div>
          {activity.rules.map((rule) => (
            <div key={`${rule.threadId}/${rule.rule.id}`} className="dp-line">
              <span className="dp-rule">
                <code>{rule.rule.summary || rule.rule.permissionKey}</code>
                <span className="dp-muted">
                  {' in '}
                  <ThreadName id={rule.threadId} name={rule.threadName} onOpen={show} />
                </span>
              </span>
              {mayClear && (
                <TextButton disabled={page.busy} onClick={() => void clear(rule)}>
                  Clear
                </TextButton>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )
}

function ThreadName({ id, name, onOpen }: { id: string; name: string | null; onOpen: (id: string) => void }) {
  if (name === null) return <>a deleted thread</>
  return (
    <button type="button" className="dp-link" title="Open this thread" onClick={() => onOpen(id)}>
      {name || 'Untitled thread'}
    </button>
  )
}

/** What this computer knows about the link to the device, in plain words and as a report to hand to an agent. */
export function DiagnosticsPanel({ view, onClose }: { view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const [addresses, setAddresses] = useState(false)
  const [copied, setCopied] = useState(false)
  const reports = useBugReportStore((state) => state.settings.enabled)
  const report = connectionReport(view, page, { addresses, now: Date.now() })
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2_000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Panel title="Diagnostics" onClose={onClose}>
      <p>{diagnosis(view)}</p>
      <pre className="dp-report">
        {report}
      </pre>
      <div className="dp-report-foot">
        {page.status && (
          <label className="dp-tog">
            <Switch checked={addresses} label="Include IP addresses" onChange={setAddresses} /> Include IP addresses
          </label>
        )}
        <span className="dp-actions">
          {reports && (
            <button type="button" className="settings-btn" onClick={() => reportError({ title: 'Connection problem between two devices', message: publicReport(view, page, Date.now()), surface: 'settings-devices' })}>
              Report a bug
            </button>
          )}
          <button
            type="button"
            className="settings-btn ui-btn-primary"
            onClick={() => void navigator.clipboard.writeText(report).then(() => setCopied(true), () => undefined)}
          >
            <Copy size={13} aria-hidden="true" /> {copied ? 'Copied' : 'Copy for agent'}
          </button>
        </span>
      </div>
    </Panel>
  )
}
