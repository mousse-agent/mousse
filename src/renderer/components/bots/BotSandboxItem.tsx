import type { ReactNode } from 'react'

/**
 * One row of the Sandbox dialog: its name left, and on the right either its value (what holds now, its details in the
 * tooltip) or its one control. `dimmed`: it doesn't apply now (the sandbox is off); `warn`: something can't start.
 */
export function BotSandboxItem({ title, value, tip, control, dimmed = false, warn = false, testId, titleId }: {
  title: ReactNode
  value?: ReactNode
  tip?: string
  control?: ReactNode
  dimmed?: boolean
  warn?: boolean
  testId?: string
  titleId?: string
}) {
  return <div className={`settings-item bot-sandbox-item${dimmed ? ' is-dimmed' : ''}`} data-testid={testId}>
    <div className="settings-item-text"><span className="settings-item-title" id={titleId}>{title}</span></div>
    <div className="settings-item-control">
      {control ?? <span className={`bot-sandbox-value${warn ? ' is-warn' : ''}`} title={tip}>{value}</span>}
    </div>
  </div>
}
