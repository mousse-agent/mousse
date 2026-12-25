import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useDaemonCall } from '../devices/useDaemonCall'
import { usePage } from './page/pageApi'
import { useWhose } from './page/Whose'
import { ChoiceRow } from './pairingParts'

interface Resolved {
  routeId: string
  user: string
  hostname: string
  port: number
  pinned: boolean
}
interface Probe {
  keyType: string
  sha256: string
  inUserKnownHosts: boolean
}
interface Profiles {
  computer: string
  os: string
  profiles: Array<{ selector: string; label: string; networking: boolean; identity?: string }>
}

type Step =
  | { kind: 'target' }
  | { kind: 'key'; resolved: Resolved; probe: Probe }
  | { kind: 'profile'; resolved: Resolved; list: Profiles }
  | { kind: 'connecting'; resolved: Resolved; list: Profiles }

/** What `newLabel` holds when the owner picks "New profile". */
const NEW = ''

/**
 * Add over SSH (1b §3.4): `user@host` or an alias, the host key's fingerprint to trust when the route has none,
 * the profile on the other computer (every one is listed, or a new one), then Connect. One way: this computer uses
 * the other one.
 */
export function SshAddSteps({ start = '', onDone }: { /** The login typed already: it is looked up at once. */ start?: string; onDone: () => void }) {
  const [step, setStep] = useState<Step>({ kind: 'target' })
  const [target, setTarget] = useState(start)
  const [choice, setChoice] = useState<string>()
  const [label, setLabel] = useState('')
  const { busy, error, call } = useDaemonCall()
  const { question, whose } = useWhose(usePage().people, busy)
  const host = (resolved: Resolved) => resolved.hostname

  const profiles = async (resolved: Resolved) => {
    const answer = await call<Profiles>('netEngine.ssh.profiles', {
      routeId: resolved.routeId,
      host: host(resolved),
      user: resolved.user
    })
    if (!answer) return
    setChoice(answer.value.profiles[0]?.selector ?? NEW)
    setStep({ kind: 'profile', resolved, list: answer.value })
  }

  const resolve = async () => {
    const answer = await call<Resolved>('netEngine.ssh.resolve', { target: target.trim() })
    if (!answer) return
    const resolved = answer.value
    if (resolved.pinned) return profiles(resolved)
    const probe = await call<Probe>('netEngine.ssh.probe', { routeId: resolved.routeId, host: host(resolved) })
    if (probe) setStep({ kind: 'key', resolved, probe: probe.value })
  }

  const starting = useRef(!!start)
  useEffect(() => {
    if (!starting.current) return
    starting.current = false
    void resolve()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const trust = async (resolved: Resolved, probe: Probe) => {
    const done = await call('netEngine.ssh.trust', {
      routeId: resolved.routeId,
      sha256: probe.sha256,
      host: host(resolved)
    })
    if (done) await profiles(resolved)
  }

  const connect = async (resolved: Resolved, list: Profiles) => {
    setStep({ kind: 'connecting', resolved, list })
    const done = await call('netEngine.ssh.connect', {
      routeId: resolved.routeId,
      target: target.trim(),
      host: host(resolved),
      user: resolved.user,
      whose,
      ...(choice ? { selector: choice } : { newLabel: label.trim() || 'Mousse' })
    })
    // A failed Connect goes back to the same list with its error shown: no new sign-in on the other computer.
    if (done) onDone()
    else setStep({ kind: 'profile', resolved, list })
  }

  return (
    <div className="engine-ssh" data-step={step.kind}>
      {step.kind === 'target' && (
        <>
          <form
            className="engine-paste"
            onSubmit={(event: FormEvent) => {
              event.preventDefault()
              void resolve()
            }}
          >
            <input
              className="settings-input"
              value={target}
              autoFocus
              placeholder="Host or SSH config alias"
              aria-label="SSH address"
              title="user@host, a host name, or a Host alias from your SSH config."
              onChange={(event) => setTarget(event.target.value)}
            />
            <button type="submit" className="settings-btn ui-btn-primary" disabled={busy || !target.trim()}>
              Continue
            </button>
          </form>
          <p className="settings-muted">Uses your SSH keys or agent, never a password.</p>
        </>
      )}

      {step.kind === 'key' && (
        <div className="engine-confirm" data-mousse-decision="">
          <p>Trust {host(step.resolved)}?</p>
          <p
            className="settings-muted engine-fingerprint"
            title={
              step.probe.inUserKnownHosts
                ? 'Your known_hosts lists the same key. Check it on the other computer anyway.'
                : 'Check this matches the other computer’s SSH key.'
            }
          >
            {step.probe.keyType} {step.probe.sha256}
          </p>
          <div className="devices-dialog-actions">
            <button
              type="button"
              className="settings-btn ui-btn-primary"
              data-mousse-decision=""
              disabled={busy}
              onClick={() => void trust(step.resolved, step.probe)}
            >
              Trust and continue
            </button>
          </div>
        </div>
      )}

      {step.kind === 'profile' && (
        <div className="engine-confirm">
          <div className="engine-choices">
            <p
              id="engine-ssh-profile-title"
              className="engine-choices-title"
              title={`This computer will use the profile you pick on ${step.list.computer}.`}
            >
              Profile on {step.list.computer}
            </p>
            <div className="engine-choice-list" role="radiogroup" aria-labelledby="engine-ssh-profile-title">
              {step.list.profiles.map((profile) => (
                <ChoiceRow
                  key={profile.selector}
                  selected={choice === profile.selector}
                  disabled={busy}
                  label={profile.label}
                  onPick={() => setChoice(profile.selector)}
                />
              ))}
              <ChoiceRow
                selected={choice === NEW}
                disabled={busy}
                label="New profile…"
                onPick={() => setChoice(NEW)}
              />
            </div>
            {choice === NEW && (
              <input
                className="settings-input"
                value={label}
                autoFocus
                placeholder="Name"
                aria-label="New profile name"
                onChange={(event) => setLabel(event.target.value)}
              />
            )}
          </div>
          {question}
          <div className="engine-ssh-effects" role="group" aria-label="What Connect does">
            <p className="engine-ssh-effects-title">What Connect does</p>
            <ul>
              <li>{step.list.computer} lets this computer in. Nothing the other way.</li>
              <li title="Nothing on that computer listens for others.">
                {step.list.computer} opens no port.
              </li>
              <li>Every connection goes through SSH.</li>
            </ul>
          </div>
          <div className="devices-dialog-actions">
            <button
              type="button"
              className="settings-btn ui-btn-primary"
              disabled={busy || whose === undefined}
              title={`${step.list.computer} won’t use this computer unless you add it there too.`}
              onClick={() => void connect(step.resolved, step.list)}
            >
              Connect
            </button>
          </div>
        </div>
      )}

      {step.kind === 'connecting' && (
        <p role="status" className="settings-muted">
          Adding {host(step.resolved)}…
        </p>
      )}

      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
    </div>
  )
}
