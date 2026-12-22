import { CopyButton } from '../settings/IconButtons'
import type { SshSetupStatus, SshUndoResult } from '../../../shared/net/local'

/** A command the user may need to run, with a copy button. */
export function CommandLine({ command, label = 'Copy command' }: { command: string; label?: string }) {
  return (
    <div className="devices-command">
      <code className="devices-code">{command}</code>
      <CopyButton text={command} label={label} />
    </div>
  )
}

type StepState = SshSetupStatus['steps'][number]['state']

const UNDO_WORD: Record<SshUndoResult['report'][number]['result'], [string, string]> = {
  undone: ['Removed', 'settings-status-ok'],
  left: ['Left in place', 'settings-status-warn'],
  skipped: ['Skipped', 'settings-muted']
}

/** What undo removed from the remote machine, and the commands left for the user. */
export function UndoReport({ result }: { result: SshUndoResult }) {
  return (
    <>
      <p role="status">{result.ok ? 'Setup changes were undone.' : 'Some setup changes could not be undone.'}</p>
      {result.report.length > 0 && (
        <ul className="devices-steps" aria-label="Undo report">
          {result.report.map((line, index) => (
            <li key={`${line.step}-${index}`}>
              <span>{line.step}{line.detail && <span className="settings-muted"> · {line.detail}</span>}</span>
              <span className={UNDO_WORD[line.result][1]}>{UNDO_WORD[line.result][0]}</span>
            </li>
          ))}
        </ul>
      )}
      {result.commands.length > 0 && (
        <>
          <p>To finish, run these on the remote machine:</p>
          {result.commands.map((command) => <CommandLine key={command} command={command} />)}
        </>
      )}
    </>
  )
}
