import { useCallback, useEffect, useState, type ReactNode } from 'react'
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
import { isThreadShownOrOpening, openThread } from '../../../lib/openThread'
import { useAppStore } from '../../../stores/appStore'
import { reportError, useBugReportStore } from '../../../stores/bugReportStore'
import { Switch } from '../../settings/SettingsRow'
import type { DeviceView } from './deviceView'
import { connectionReport, diagnosis, publicReport } from './diagnostics'
import { usePage } from './pageApi'
import { IconButton, TextButton } from './parts'

function Panel({ id, title, onClose, children }: { id: string; title: string; onClose: () => void; children: ReactNode }) {
  return (
    <section className="dp-panel" aria-label={title} data-move={`panel-${id}`}>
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

/** What the device did on this computer lately, and what it may run without asking. */
export function ActivityPanel({ view, onClose }: { view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const { node, name } = view
  const [activity, setActivity] = useState<DeviceActivity | null>()
  const load = useCallback(
    () =>
      window.mousse.platformRequest
        .request<DeviceActivity>('bridge.activity', { node })
        .catch(() => null),
    [node]
  )
  useEffect(() => {
    let live = true
    const read = () => void load().then((value) => live && setActivity((held) => value ?? held ?? null))
    read()
    const timer = setInterval(read, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [load])
  const clear = async (rule?: DeviceRuleView) => {
    const answer = (await page.act('bridge.clearDeviceRules', {
      node,
      ...(rule ? { threadId: rule.threadId, ruleId: rule.rule.id } : {})
    })) as DeviceRulesCleared | undefined
    if (answer?.rules) setActivity((held) => held && { ...held, rules: answer.rules })
  }
  const show = (threadId: string) =>
    void openThread(threadId).then(() => {
      if (isThreadShownOrOpening(threadId)) useAppStore.getState().setSettingsOpen(false)
    })
  const did = activity && describeDeviceActivity(activity.counts)
  const extra = activity && [
    activity.uncertain ? `${activity.uncertain} may not have finished` : '',
    activity.refused ? `${activity.refused} refused` : ''
  ].filter(Boolean)
  return (
    <Panel id="activity" title={`What ${name} did here`} onClose={onClose}>
      {activity === undefined ? null : !activity ? (
        <p className="dp-muted">This can’t be read right now.</p>
      ) : (
        <>
          <p className="dp-muted">
            {did ? `Last 7 days: ${did}` : 'It changed nothing here in the last 7 days'}
            {extra?.length ? ` (${extra.join(', ')})` : ''}.
          </p>
          {activity.entries.length > 0 && (
            <ul className="dp-activity" data-still="">
              {activity.entries.map((entry, index) => (
                <li key={`${entry.at}-${entry.method}-${index}`} className={entry.kind === 'refused' ? 'refused' : undefined}>
                  <span className="dp-muted">{formatAgo(entry.at, Date.now())}</span>
                  <span>
                    {describeActivityEntry(entry)}
                    {entry.actor === 'agent' && ' by an agent'}
                    {entry.thread && (
                      <>
                        {' in '}
                        <ThreadName id={entry.thread.id} name={entry.thread.name} onOpen={show} />
                      </>
                    )}
                    {entry.project?.name && `, project ${entry.project.name}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {activity.reads.calls > 0 && (
            <p className="dp-muted">
              It read from this computer {activity.reads.calls === 1 ? 'once' : `${activity.reads.calls} times`} ({formatBytes(activity.reads.bytes)}) in the last day.
            </p>
          )}
          {activity.rules.length > 0 && (
            <div className="dp-rules">
              <div className="dp-panel-head">
                <b>Runs without asking</b>
                <TextButton disabled={page.busy} title="It asks again next time" onClick={() => void clear()}>
                  Clear all
                </TextButton>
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
                  <TextButton disabled={page.busy} onClick={() => void clear(rule)}>
                    Clear
                  </TextButton>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Panel>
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
    <Panel id="diagnostics" title="Diagnostics" onClose={onClose}>
      <p>{diagnosis(view)}</p>
      <pre className="dp-report" data-still="">
        {report}
      </pre>
      <div className="dp-report-foot">
        <label className="dp-tog">
          <Switch checked={addresses} label="Include IP addresses" onChange={setAddresses} /> Include IP addresses
        </label>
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
