import { useState } from 'react'
import { Modal } from '../ui/Modal'
import { CommandLine, UndoReport } from './SshParts'
import { useDaemonCall } from './useDaemonCall'
import type { SshRecordView, SshUndoResult, SshUpdateResult } from '../../../shared/net/local'

interface RecordDialogProps {
  record: SshRecordView
  /** The device name, or the SSH endpoint for a setup that never joined. */
  name: string
  onClose: () => void
  /** Reload devices after a change. */
  onDone: () => void
}

const btn = 'settings-btn devices-dialog-btn'

/** Confirms undoing a remote machine setup, then shows what came off the machine. */
export function UndoSetupDialog({ record, name, onClose, onDone }: RecordDialogProps) {
  const { busy, error, call } = useDaemonCall()
  const [result, setResult] = useState<SshUndoResult>()
  const undo = async () => {
    const answer = await call<SshUndoResult>('net.ssh.undo', { id: record.id })
    if (answer) { setResult(answer.value); onDone() }
  }
  return (
    <Modal
      open
      title={`Undo setup on ${name}?`}
      onClose={onClose}
      footer={result
        ? <button type="button" className={`${btn} primary`} onClick={onClose}>Close</button>
        : <button type="button" className={`${btn} danger-fill`} disabled={busy} onClick={() => void undo()}>Undo setup</button>}
    >
      <div className="devices-dialog">
        {result ? <UndoReport result={result} /> : (
          <p>This stops Mousse on {name} (<code className="devices-code">{record.endpoint}</code>) and removes what setup installed or changed there. Its data and identity stay on the machine.</p>
        )}
        {error && <p role="alert" className="chat-error">{error}</p>}
      </div>
    </Modal>
  )
}

/** Updates Mousse on a remote machine this computer set up. */
export function UpdateRemoteDialog({ record, name, onClose, onDone }: RecordDialogProps) {
  const { busy, error, call } = useDaemonCall()
  const [result, setResult] = useState<SshUpdateResult>()
  const update = async () => {
    const answer = await call<SshUpdateResult>('net.ssh.update', { id: record.id })
    if (answer) { setResult(answer.value); onDone() }
  }
  return (
    <Modal
      open
      title={`Update Mousse on ${name}?`}
      onClose={onClose}
      footer={result
        ? <button type="button" className={`${btn} primary`} onClick={onClose}>Close</button>
        : <button type="button" className={`${btn} primary`} disabled={busy} onClick={() => void update()}>Update</button>}
    >
      <div className="devices-dialog">
        {!result && <p>Threads running on {name} will be interrupted while Mousse restarts there.{record.version ? ` It runs ${record.version} now.` : ''}</p>}
        {busy && <p role="status" className="settings-muted">Updating…</p>}
        {result?.ok && <p role="status" className="settings-status-ok">{result.version ? `${name} now runs Mousse ${result.version}.` : `${name} is up to date.`}</p>}
        {result && !result.ok && <p role="alert" className="chat-error">{result.detail || 'The update did not finish.'}</p>}
        {result?.command && (
          <>
            <p>Run this on {name} to update it:</p>
            <CommandLine command={result.command} />
          </>
        )}
        {error && <p role="alert" className="chat-error">{error}</p>}
      </div>
    </Modal>
  )
}
