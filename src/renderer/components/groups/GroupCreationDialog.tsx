import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check } from '../../lib/icons'
import { useLocalProjects } from '../../hooks/useLocalProjects'
import {
  type CreationSession,
  normalizeName,
  useGroupsStore,
  validName
} from '../../stores/groupsStore'
import { answerConsent, type AgentConsent } from '../../stores/groupCreations'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { Select } from '../ui/Select'
import { RosterAvatar } from './GroupEditors'
import { bounded } from './groupReview'
import { useGroupCreation } from './useGroupCreation'
import type { AgentDefinitionSummary } from '../../../shared/agents/types'
import '../../styles/groups.css'

const titles = {
  draft: 'Create a new Group',
  link: 'Connect your server',
  review: 'Confirm your server',
  signIn: 'Sign in to create your Group'
}

/** This computer's published agents, under the names they were published with, read once as the dialog opens. */
function useSavedAgents(): { id: string; name: string; available: boolean }[] {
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

export function GroupCreationDialog({
  session,
  close
}: {
  session: CreationSession
  close: () => void
}) {
  const flow = useGroupCreation(session, close)
  const { step, busy, server, candidate, input, codeInput, error } = flow
  const agents = useSavedAgents()
  const projects = useLocalProjects()
  const online = useGroupsStore((s) => s.online)
  const join = useGroupsStore((s) => s.join)
  const [usage, setUsage] = useState<{used: number; limit: number}>()
  useEffect(() => {
    if (step !== 'draft' || server || !online) return
    let current = true
    void session.port.usage?.().then(value => { if (current) setUsage(value) }).catch(() => {})
    return () => { current = false }
  }, [session, step, server, online])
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
  // Adding agents is not offered on your own server yet: its client has no consent step for them.
  const localAgents = server ? [] : agents
  const available = (id: string) => localAgents.some((a) => a.id === id && a.available)
  const choicesValid =
    // Agents are not offered on your own server, so a choice made before picking it does not count there.
    (!projectId || projects.some((p) => p.id === projectId)) && (!!server || selected.every(available))
  const disabled = busy || !online
  const canBack = step === 'link' || step === 'review' || step === 'signIn'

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
    if (disabled || !choicesValid) return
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
  return (
    <Modal
      open
      className="group-dialog group-creation"
      title={titles[step]}
      onClose={flow.dismiss}
      headerStart={
        canBack && (
          <button className="settings-icon-btn" title="Back" aria-label="Back" onClick={flow.back}>
            <ArrowLeft size={16} />
          </button>
        )
      }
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
                disabled || !valid || !choicesValid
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
          {!server && usage && <p>{usage.used} of {usage.limit} hosted Groups used</p>}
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
          <p>
            Everyone in this Group joins <strong>#general</strong> automatically, including bots.
          </p>
          {server && (
            <div className="group-destination">
              <Check size={16} />
              <strong>{server.host}</strong>
              <button className="settings-btn" disabled={busy} onClick={flow.chooseServer}>
                Change server
              </button>
            </div>
          )}
          <p>
            Messages are stored on {server ? server.host : 'Mousse servers'}. Operators can read
            them.
          </p>
          {!server && join && (
            <div className="group-join-option">
              <span>Have an invite link?</span>
              <button
                type="button"
                className="settings-btn"
                disabled={busy}
                onClick={() => {
                  flow.dismiss()
                  useGroupsStore.getState().openJoin()
                }}
              >
                Join a Group
              </button>
            </div>
          )}
        </>
      )}
      {step === 'link' && (
        <>
          <p>Paste the setup link and code from your server.</p>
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
      {step === 'signIn' && (
        <>
          <p>
            Signing in links this device to your account so you can create and open Groups here.
          </p>
          {secret('Paste code', () => flow.signIn(true))}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div role="status" className="group-create-status">
        {busy ? 'Working…' : !online ? 'Reconnect to continue.' : ''}
      </div>
    </Modal>
  )
}

/** Asked once the new Group is open: its agents join only on a yes. */
export function GroupAgentsConsent({ consent }: { consent: AgentConsent }) {
  const agents = useSavedAgents()
  const creation = useGroupsStore((s) => s.creation)
  const online = useGroupsStore((s) => s.online)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const done = () => answerConsent(consent)
  async function add() {
    if (busy || !creation) return
    setBusy(true)
    setError('')
    const result = await bounded(
      creation.port['groups.confirm']({ operationId: consent.opId, decision: 'add_agents' })
    ).catch(() => undefined)
    if (result?.state !== 'ready') {
      setBusy(false)
      setError('Your Group is ready. Could not add agents.')
      return
    }
    // The agents are in. A slow refresh must not ask for them again.
    await bounded(useGroupsStore.getState().refresh()).catch(() => undefined)
    done()
  }
  const named = consent.agentIds.map((id) => agents.find((a) => a.id === id))
  return (
    <Modal
      open
      className="group-dialog group-creation"
      title="Add agents to your Group?"
      onClose={done}
      footer={
        <>
          <button className="settings-btn" onClick={done}>
            {busy ? 'Close' : 'Not now'}
          </button>
          <button
            className="settings-btn ui-btn-primary"
            disabled={busy || !online || !creation || !named.every((a) => a?.available)}
            onClick={() => void add()}
          >
            Add agents
          </button>
        </>
      }
    >
      <p>
        Everyone in this Group can ask these agents to work. Agents can read messages in #general.
      </p>
      <strong>{named.map((a) => a?.name ?? 'Unavailable agent').join(', ')}</strong>
      <p>Your Group is ready even if you skip this step.</p>
      {error && <p role="alert">{error}</p>}
    </Modal>
  )
}
