import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Check, Hash, Server } from '../../lib/icons'
import { useLocalProjects } from '../../hooks/useLocalProjects'
import {
  type CreationSession,
  normalizeName,
  useGroupsStore,
  validName
} from '../../stores/groupsStore'
import { useGroupCreations } from '../../stores/groupCreations'
import { Select } from '../ui/Select'
import { GroupFact, GroupPane } from './GroupPane'
import { ServerToTrust } from './ServerToTrust'
import { useGroupCreation } from './useGroupCreation'
import '../../styles/groups.css'

const titles = {
  draft: undefined,
  link: 'Connect your server',
  review: 'Confirm your server',
  trust: 'Trust this server?',
  signIn: 'Sign in to create your Group'
}

/** The Create side of the Create or join dialog. */
export function GroupCreationPane({
  session,
  shown,
  leaveOwn,
  close
}: {
  session: CreationSession
  /** Only a server of the person's own can be used now. Back from its link leads here. */
  leaveOwn?: () => void
  /** On screen, not behind the Join side. */
  shown: boolean
  close: () => void
}) {
  const flow = useGroupCreation(session, close, !!leaveOwn)
  const { step, busy, server, candidate, asked, input, codeInput, error } = flow
  const projects = useLocalProjects()
  const online = useGroupsStore((s) => s.online)
  const [usage, setUsage] = useState<{used: number; limit: number}>()
  const refusals = useGroupCreations((s) => s.refusals)
  useEffect(() => {
    if (step !== 'draft' || server || !online) return
    let current = true
    void session.port.usage?.().then(value => { if (current) setUsage(value) }).catch(() => {})
    return () => { current = false }
  }, [session, step, server, online, refusals])
  const full = !server && !!usage && usage.used >= usage.limit
  // The Group asked for here starts with whoever signs in next. Leaving for Join ends that, so signing in there makes
  // no Group: this goes back to the form, which keeps its choices.
  useEffect(() => {
    if (!shown && step === 'signIn') flow.back()
  }, [shown])
  const [name, setName] = useState('')
  const [projectId, setProject] = useState('')
  const nameField = useRef<HTMLInputElement>(null)
  const firstAction = useRef<HTMLButtonElement>(null)
  const previous = useRef(step)
  const privateField = useCallback(
    (field: HTMLInputElement | null) => {
      if (input.current) input.current.value = ''
      input.current = field
    },
    [input]
  )
  const valid = validName(name, false)
  const choicesValid = !projectId || projects.some((p) => p.id === projectId)
  const disabled = busy || !online

  useEffect(() => {
    if (previous.current !== step) {
      previous.current = step
      const field = nameField.current ?? input.current ?? firstAction.current
      if (!field?.disabled) field?.focus()
    }
  }, [step, input])

  function onEnter(event: KeyboardEvent<HTMLInputElement>, send: () => void) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    // Focus can return to the opener before Chromium performs Enter's default click.
    event.preventDefault()
    if (!disabled) send()
  }

  function submit() {
    if (!valid) return nameField.current?.focus()
    if (disabled || full || !choicesValid) return
    flow.create({
      name: normalizeName(name),
      ...(projectId ? { projectId } : {})
    })
  }
  const action = (label: string, click: () => void, blocked = disabled) => (
    <button
      ref={firstAction}
      type="button"
      className="settings-btn ui-btn-primary"
      disabled={blocked}
      onClick={click}
    >
      {label}
    </button>
  )
  const secret = (label: string, send: () => void) => (
    <label>
      {label}
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        disabled={busy}
        ref={privateField}
        onKeyDown={(e) => onEnter(e, send)}
      />
    </label>
  )
  const about = {
    draft: (
      <>
        {!server && usage && <p>{usage.used} of {usage.limit} hosted Groups used</p>}
        <GroupFact icon={Hash}>
          Everyone in this Group joins <strong>#general</strong> automatically.
        </GroupFact>
        <GroupFact icon={Server}>
          Messages are stored on {server ? server.host : 'Mousse servers'}. Operators can read them.
        </GroupFact>
      </>
    ),
    link: <p>Paste the setup link and code from your server.</p>,
    review: undefined,
    trust: undefined,
    signIn: (
      <p>Signing in links this device to your account so you can create and open Groups here.</p>
    )
  }
  return (
    <GroupPane
      title={titles[step]}
      onBack={step === 'link' && leaveOwn ? leaveOwn : flow.back}
      about={about[step]}
      footer={
        <>
          {step === 'draft' && (
            <>
              {!server && session.port.servers && (
                <button className="group-selfhost" disabled={busy} onClick={flow.chooseServer}>
                  selfhost your spaces
                </button>
              )}
              {action(
                server ? 'Create on ' + server.host : 'Create Group',
                submit,
                disabled || full || !valid || !choicesValid
              )}
            </>
          )}
          {step === 'link' && action('Review server', flow.discover)}
          {step === 'review' && action('Connect', () => flow.confirm())}
          {step === 'trust' && action('Trust server', () => flow.confirm(true))}
          {step === 'signIn' && (
            <>
              <button
                className="settings-btn"
                disabled={disabled}
                onClick={() => flow.signIn(true)}
              >
                Use code
              </button>
              {action('Continue in browser', () => flow.signIn(false))}
            </>
          )}
        </>
      }
    >
      {step === 'draft' && (
        <>
          <label>
            Group name
            <input
              ref={nameField}
              aria-label="Group name"
              aria-invalid={!!name && !valid}
              placeholder="e.g. atlas-launch"
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => onEnter(e, submit)}
            />
          </label>
          {name && !valid && (
            <p role="alert">Enter a name with 1–120 characters and no control characters.</p>
          )}
          <div className="group-project">
            Project (optional)
            <Select
              ariaLabel="Project"
              disabled={busy}
              value={projectId}
              onChange={setProject}
              options={[
                { value: '', label: 'No project' },
                ...projects.map((p) => ({ value: p.id, label: p.name }))
              ]}
            />
          </div>
          {!choicesValid && (
            <button
              className="settings-btn"
              onClick={() => setProject('')}
            >
              Clear unavailable choices
            </button>
          )}
          {server && (
            <div className="group-destination">
              <Check size={16} />
              <strong>{server.host}</strong>
              <button className="settings-btn" disabled={busy} onClick={flow.chooseServer}>
                Change server
              </button>
            </div>
          )}
        </>
      )}
      {step === 'link' && (
        <>
          {secret('Setup link', flow.discover)}
          <label>
            Setup code
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label="Setup code"
              disabled={busy}
              ref={codeInput}
              onKeyDown={(e) => onEnter(e, flow.discover)}
            />
          </label>
        </>
      )}
      {step === 'review' && candidate && (
        <>
          <strong>{candidate.host}</strong>
          <p>Check that this key matches the one your server shows.</p>
          <code>{candidate.fingerprint}</code>
          <p>You can create Groups here. Server operators can read messages.</p>
          {candidate.trust === 'new' && (
            <p>You haven’t used this server before. Connect to ask it who it is. Nothing is saved yet.</p>
          )}
        </>
      )}
      {step === 'trust' && asked && <ServerToTrust server={asked} from="your server" />}
      {step === 'signIn' && secret('Paste code', () => flow.signIn(true))}
      {error && <p role="alert">{error}</p>}
      <div role="status" className="group-create-status">
        {busy ? 'Working…' : !online ? 'Reconnect to continue.' : ''}
      </div>
    </GroupPane>
  )
}
