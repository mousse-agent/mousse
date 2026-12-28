import { useEffect, useRef, useState } from 'react'
import {
  isFinishedPhase,
  parseRemoteUpdateStatus,
  remoteUpdateLimits,
  type RemoteUpdateError,
  type RemoteUpdateStatus,
  type RemoteUpdateStep
} from '../../../shared/remoteUpdates'
import { updateCall, type UpdateCall } from '../netEngine/page/updateCall'
import { Modal } from '../ui/Modal'
import { errorText } from './useDaemonCall'

const btn = 'settings-btn'

/** Why an update of `name` stopped, in one line, with the reason that computer gave (`detail`) when it gave one. */
export function remoteUpdateErrorText(error: RemoteUpdateError | undefined, name: string, version: string, detail?: string): string {
  const base = remoteUpdateErrorBase(error, name, version)
  return detail ? `${base.replace(/\.$/u, '')}: ${detail}` : base
}

function remoteUpdateErrorBase(error: RemoteUpdateError | undefined, name: string, version: string): string {
  switch (error) {
    case 'not_accepting':
      return `Mousse isn't open on ${name}.`
    case 'busy':
      return `${name} is already updating.`
    case 'version_unavailable':
      return `${name} can't get ${version} from its update feed.`
    case 'download_failed':
      return `The download failed on ${name}.`
    case 'install_failed':
      return `The install failed on ${name}.`
    case 'expired':
      return 'The update timed out. Try again.'
    case 'forbidden':
      return `Needs Full on ${name}.`
    case 'cancelled':
      return `Cancelled on ${name}.`
    default:
      return `${name} stopped the update. Try again.`
  }
}

/** The running-turns line of the confirmation. */
export function runningTurnsText(turns: number, name: string): string {
  if (turns === 0) return `No turns are running on ${name}.`
  return turns === 1 ? `1 running turn on ${name} will stop.` : `${turns} running turns on ${name} will stop.`
}

/** What the other computer does while it prepares, in a few words. */
function preparingText(step: RemoteUpdateStep | undefined, name: string, percent: number | undefined): string {
  switch (step) {
    case 'checking':
      return `Checking the release on ${name}…`
    case 'verifying':
      return `Verifying on ${name}…`
    case 'unpacking':
      return `Unpacking on ${name}…`
    case 'testing':
      return `Testing on ${name}…`
    default:
      return `Downloading on ${name}…${percent !== undefined ? ` ${percent}%` : ''}`
  }
}

type View =
  | { step: 'asking' }
  | { step: 'status'; status: RemoteUpdateStatus }
  | { step: 'returning'; since: number }
  | { step: 'done' }
  | { step: 'late' }
  | { step: 'error'; text: string }

async function ask(at: string | undefined, params: UpdateCall): Promise<RemoteUpdateStatus> {
  const status = parseRemoteUpdateStatus(await updateCall(at, params))
  if (!status) throw new Error('No answer from that computer.')
  return status
}

/**
 * Updates another of the user's computers to `version` (this computer's, or that of the computer `at`, whose page it is
 * asked on and which then does the asking): it downloads there first, then the
 * confirmation shows the turns running there, and Install starts the 10-second countdown on its screen. Closing
 * before Install cancels; the dialog then follows it until it runs the new version. With `rollback`, `version` is the
 * one that computer kept from before (it names it itself, and refuses any other), and the same steps put it back.
 */
export function RemoteUpdateDialog({
  node,
  name,
  version,
  runs,
  rollback = false,
  at,
  onClose
}: {
  node: string
  name: string
  version: string
  /** The version that computer reports now (from the device list), to see it come back updated. */
  runs?: string
  rollback?: boolean
  at?: string
  onClose: () => void
}) {
  const [view, setView] = useState<View>({ step: 'asking' })
  const [busy, setBusy] = useState(false)
  const job = useRef('')
  const alive = useRef(true)
  const limits = useRef(remoteUpdateLimits({}))

  useEffect(() => {
    alive.current = true
    void (async () => {
      try {
        const status = await ask(at, { node, step: 'prepare', version, ...(rollback ? { rollback: true as const } : {}) })
        if (!alive.current) return
        job.current = status.job
        setView(status.phase === 'failed' ? { step: 'error', text: remoteUpdateErrorText(status.error, name, version, status.detail) } : { step: 'status', status })
      } catch (cause) {
        if (alive.current) setView({ step: 'error', text: errorText(cause) })
      }
    })()
    return () => {
      alive.current = false
    }
  }, [at, node, name, version, rollback])

  // While it downloads or waits for Install, read its status (and its running turns) about once a second.
  const phase = view.step === 'status' ? view.status.phase : undefined
  useEffect(() => {
    if (!phase || isFinishedPhase(phase) || phase === 'installing') return
    const timer = setInterval(() => {
      void ask(at, { node, step: 'status', job: job.current }).then(
        (status) => {
          if (!alive.current) return
          if (status.phase === 'failed' || status.phase === 'cancelled')
            setView({ step: 'error', text: remoteUpdateErrorText(status.error, name, version, status.detail) })
          else if (status.phase === 'installing') setView({ step: 'returning', since: Date.now() })
          else setView({ step: 'status', status })
        },
        // Unreachable once it counts down: its service stops for the installer.
        () => {
          if (alive.current && (phase === 'countdown' || phase === 'waiting')) setView({ step: 'returning', since: Date.now() })
        }
      )
    }, limits.current.pollMs)
    return () => clearInterval(timer)
  }, [phase, at, node, name, version])

  // After the install: it comes back on the new version, or says it has not yet.
  const returning = view.step === 'returning' ? view.since : undefined
  useEffect(() => {
    if (returning === undefined) return
    if (runs === version) {
      setView({ step: 'done' })
      return
    }
    const timer = setInterval(() => {
      if (Date.now() - returning > limits.current.returnMs) setView({ step: 'late' })
      else {
        void updateCall(at, { node, step: 'refresh' }).catch(() => undefined)
        // A computer whose restart failed comes back on its previous version and answers the request with why, and one
        // that missed an answer before the install may have been told to cancel.
        if (job.current)
          void ask(at, { node, step: 'status', job: job.current }).then(
            (status) => {
              if (alive.current && isFinishedPhase(status.phase) && status.error !== 'unknown_job')
                setView({ step: 'error', text: remoteUpdateErrorText(status.error, name, version, status.detail) })
            },
            () => undefined
          )
      }
    }, Math.max(limits.current.pollMs, 5_000))
    return () => clearInterval(timer)
  }, [returning, runs, version, at, node, name])

  const close = () => {
    // Nothing installed yet: the other computer drops the download request.
    if (view.step === 'status' && (view.status.phase === 'preparing' || view.status.phase === 'ready'))
      void updateCall(at, { node, step: 'cancel', job: job.current }).catch(() => undefined)
    onClose()
  }

  const install = async (turns: number) => {
    setBusy(true)
    try {
      const status = await ask(at, { node, step: 'install', job: job.current, runningTurns: turns })
      if (!alive.current) return
      setView(status.phase === 'failed' || status.phase === 'cancelled' ? { step: 'error', text: remoteUpdateErrorText(status.error, name, version, status.detail) } : { step: 'status', status })
    } catch (cause) {
      if (alive.current) setView({ step: 'error', text: errorText(cause) })
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const ready = view.step === 'status' && view.status.phase === 'ready' ? view.status : undefined
  return (
    <Modal
      open
      title={rollback ? `Roll back ${name} to ${version}?` : `Update ${name} to ${version}?`}
      onClose={close}
      footer={
        ready ? (
          <button type="button" className={`${btn} primary`} disabled={busy} onClick={() => void install(ready.runningTurns)}>
            {rollback ? 'Roll back' : 'Install'}
          </button>
        ) : view.step === 'done' || view.step === 'late' || view.step === 'error' ? (
          <button type="button" className={btn} onClick={onClose}>
            Close
          </button>
        ) : undefined
      }
    >
      <div className="devices-dialog">
        {view.step === 'asking' && <p role="status" className="settings-muted">Asking {name}…</p>}
        {view.step === 'status' && view.status.phase === 'preparing' && (
          <p role="status" className="settings-muted">
            {preparingText(view.status.step, name, view.status.percent)}
          </p>
        )}
        {ready && (
          <>
            <p>{runningTurnsText(ready.runningTurns, name)}</p>
            <p className="settings-muted" title="Every Mousse home that runs from the same install there stops while it updates.">
              Other Mousse homes sharing its install stop too.
            </p>
          </>
        )}
        {view.step === 'status' && (view.status.phase === 'countdown' || view.status.phase === 'waiting') && (
          <p role="status" className="settings-muted">
            {view.status.phase === 'waiting' ? `Waiting for turns on ${name} to finish…` : `Updating ${name} in a few seconds. It can cancel there.`}
          </p>
        )}
        {view.step === 'returning' && <p role="status" className="settings-muted">{rollback ? `Rolling back ${name}…` : `Installing on ${name}…`}</p>}
        {view.step === 'done' && <p role="status" className="settings-status-ok">{name} now runs {version}.</p>}
        {view.step === 'late' && <p role="alert" className="chat-error">{name} hasn't come back yet. Check it there.</p>}
        {view.step === 'error' && <p role="alert" className="chat-error">{view.text}</p>}
      </div>
    </Modal>
  )
}
