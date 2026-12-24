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
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Select } from '../ui/Select'
import { RosterAvatar } from './GroupEditors'
import { GroupFact, GroupPane } from './GroupPane'
import { useGroupCreation } from './useGroupCreation'
import type { AgentDefinitionSummary } from '../../../shared/agents/types'
import '../../styles/groups.css'

const titles = {
  draft: undefined,
  link: 'Connect your server',
  review: 'Confirm your server',
  signIn: 'Sign in to create your Group'
}

/** This computer's published agents, under the names they were published with, read once as the dialog opens. */
export function useSavedAgents(): { id: string; name: string; available: boolean }[] {
  const [agents, setAgents] = useState<AgentDefinitionSummary[]>([])
  useEffect(() => {
    let current = true
    void window.mousse.platformRequest
      .request<AgentDefinitionSummary[]>('agentDefinitions.list', { archived: false })
      .then((list) => { if (current) setAgents(list) })
      .catch(() => {})
    return () => { current = false }
  }, [])
  return agents
    .flatMap((a) => (a.publishedName ? [{ id: a.id, name: a.publishedName, available: a.enabled }] : []))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The Create side of the Create or join dialog. */
export function GroupCreationPane({
  session,
  shown,
  close
}: {
  session: CreationSession
  /** On screen, not behind the Join side. */
  shown: boolean
  close: () => void
}) {
  const flow = useGroupCreation(session, close)
  const { step, busy, server, candidate, input, codeInput, error } = flow
  const agents = useSavedAgents()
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
  const [selected, setSelected] = useState<string[]>([])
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
  // Only where they can be added afterwards: never on your own server, whose client has no consent step for them.
  const localAgents = server || !session.port.addsAgents ? [] : agents
  const available = (id: string) => localAgents.some((a) => a.id === id && a.available)
  const choicesValid =
    // Agents are not offered on your own server, so a choice made before picking it does not count there.
    (!projectId || projects.some((p) => p.id === projectId)) && (!!server || selected.every(available))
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
      ...(projectId ? { projectId } : {}),
      ...(selected.length && !server ? { agentIds: selected } : {})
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
          Everyone in this Group joins <strong>#general</strong> automatically, including bots.
        </GroupFact>
        <GroupFact icon={Server}>
          Messages are stored on {server ? server.host : 'Mousse servers'}. Operators can read them.
        </GroupFact>
      </>
    ),
    link: <p>Paste the setup link and code from your server.</p>,
    review: undefined,
    signIn: (
      <p>Signing in links this device to your account so you can create and open Groups here.</p>
    )
  }
  return (
    <GroupPane
      title={titles[step]}
      onBack={flow.back}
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
          {step === 'review' && action('Connect', flow.confirm)}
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
          {!!localAgents.length && (
            <section className="group-picker">
              <h4>
                Bots{' '}
                <small>
                  {selected.length} of {localAgents.length}
                </small>
              </h4>
              {localAgents.map((a) => (
                <SettingsRow
                  key={a.id}
                  title={a.name}
                  leading={<RosterAvatar name={a.name} bot />}
                  description={a.available ? undefined : 'Unavailable'}
                  control={
                    <Switch
                      checked={selected.includes(a.id)}
                      label={a.name}
                      disabled={busy || (!a.available && !selected.includes(a.id))}
                      onChange={(on) =>
                        setSelected(on ? [...selected, a.id] : selected.filter((i) => i !== a.id))
                      }
                    />
                  }
                />
              ))}
            </section>
          )}
          {!choicesValid && (
            <button
              className="settings-btn"
              onClick={() => {
                setProject('')
                setSelected([])
              }}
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
        </>
      )}
      {step === 'signIn' && secret('Paste code', () => flow.signIn(true))}
      {error && <p role="alert">{error}</p>}
      <div role="status" className="group-create-status">
        {busy ? 'Working…' : !online ? 'Reconnect to continue.' : ''}
      </div>
    </GroupPane>
  )
}
