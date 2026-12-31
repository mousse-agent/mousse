import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { SpeechConnection, SpeechUse } from '../../shared/speechProviders'
import { SecretRow } from '../components/settings/SecretRow'
import { SettingsGroup, SettingsRow } from '../components/settings/SettingsRow'
import { Collapse } from '../components/ui/Collapse'
import { Loader2, Plus, Trash2, X } from '../lib/icons'
import { ProviderIcon } from '../lib/providerIcons'
import { connectable, ConnectProvider } from '../speechModels/ConnectProvider'
import { useLeaving } from '../speechModels/useLeaving'
import { refusedText, saveSpeechKey, speechKeyProblem, type SpeechConnectionsRead } from './speechConnections'

const USES: Record<SpeechUse, string> = { listen: 'Listening only', speak: 'Speaking only', both: 'Listening and speaking' }

/** Why the providers of `name` are not shown. */
function problemText(problem: NonNullable<SpeechConnectionsRead['problem']>, name: string | undefined): string {
  if (!name) return 'Could not read the speech providers. Trying again when they change.'
  if (problem === 'outdated') return `Update Mousse on ${name} to see and connect its speech providers here.`
  return problem === 'refused' ? refusedText(name) : `Could not read the speech providers of ${name}. Trying again.`
}

/**
 * Settings, Speech: the providers this computer, or `computer`, can use for speech. Those with a key of their own for
 * speech are connected, changed and disconnected here; those of Settings, Providers are only named. `inUse` says what
 * uses one now; `readUse` asks another computer for it again before a disconnect is
 * asked about, and says whether it answered.
 */
export function SpeechProviders({ computer, read, inUse, readUse }: { computer?: { node: string; name: string }; read: SpeechConnectionsRead; inUse(id: string): string | undefined; readUse?(): Promise<boolean> }) {
  const { connections, problem, fresh } = read
  const [connecting, setConnecting] = useState(false)
  const { leaving, leave } = useLeaving()
  // A row that was just removed stays until it has folded away.
  const [shown, setShown] = useState<readonly SpeechConnection[]>([])
  if (connections) {
    const next = [...shown.map((entry) => connections.find(({ id }) => id === entry.id) ?? entry), ...connections.filter(({ id }) => !shown.some((entry) => entry.id === id))]
    if (next.length !== shown.length || next.some((entry, index) => entry !== shown[index])) setShown(next)
  }
  const close = (): void => leave(() => setConnecting(false))
  return (
    <>
      <SettingsGroup
        title="Speech providers"
        anchor="speech-providers"
        className="sp-providers"
        action={connections && connectable(connections).length > 0 ? (
          <button type="button" className="settings-btn" onClick={() => setConnecting(true)}><Plus size={14} aria-hidden="true" />Connect provider</button>
        ) : undefined}
      >
        {!connections && problem && <SettingsRow description={<span role="status">{problemText(problem, computer?.name)}</span>} />}
        {connections && (
          <>
            <Collapse open={connections.length === 0}><SettingsRow description="None connected. Downloaded models work without one." /></Collapse>
            {shown.map((entry) => (
              <Fold key={entry.id} open={connections.some(({ id }) => id === entry.id)} enter={entry.id === fresh}>
                {entry.own ? <OwnProvider computer={computer} connection={entry} fresh={entry.id === fresh} inUse={inUse(entry.id)} readUse={readUse} /> : <SharedProvider connection={entry} />}
              </Fold>
            ))}
          </>
        )}
      </SettingsGroup>
      {connecting && <ConnectProvider computer={computer} connections={connections} leaving={leaving} onClose={close} onConnected={close} />}
    </>
  )
}

/** Unfolds a row that was just added: Collapse shows a first render as it is, without motion. */
function Fold({ open, enter, children }: { open: boolean; enter: boolean; children: ReactNode }) {
  const [ready, setReady] = useState(!enter)
  useEffect(() => setReady(true), [])
  return <Collapse open={open && ready}>{children}</Collapse>
}

const logo = (id: string) => <ProviderIcon providerId={id} size={16} />

function SharedProvider({ connection: { id, label } }: { connection: SpeechConnection }) {
  return <SettingsRow title={label} leading={logo(id)} description={id.startsWith('local-') ? 'Set up in Settings, Providers' : 'Uses your key from Settings, Providers'} />
}

function OwnProvider({ computer, connection: { id, label, use }, fresh, inUse, readUse }: { computer?: { node: string; name: string }; connection: SpeechConnection; fresh: boolean; inUse: string | undefined; readUse?(): Promise<boolean> }) {
  const inputId = useId()
  const [asking, setAsking] = useState(false)
  const [checking, setChecking] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const disconnect = useRef<HTMLButtonElement>(null)
  const save = async (key: string | null): Promise<void> => {
    try {
      await saveSpeechKey(computer?.node, id, key, true)
    } catch (problem) {
      throw new Error(speechKeyProblem(problem, computer?.name))
    }
  }
  const ask = async (): Promise<void> => {
    setError(null)
    if (readUse) {
      setChecking(true)
      const answered = await readUse()
      setChecking(false)
      if (!answered) return setError(`Could not check what uses it on ${computer?.name}. Try again.`)
    }
    setAsking(true)
  }
  const remove = async (): Promise<void> => {
    setRemoving(true)
    setError(null)
    // The row folds away with its question still in it.
    await save(null).catch((problem: Error) => { setError(problem.message); setAsking(false) })
    setRemoving(false)
  }
  const cancel = (): void => {
    setAsking(false)
    requestAnimationFrame(() => disconnect.current?.focus())
  }
  const said = error ? <span className="settings-status-bad" role="alert">{error}</span>
    : asking && inUse ? <span className="settings-status-warn">{inUse}</span>
    : fresh ? <span className="settings-status-ok">Connected</span>
    : USES[use]
  return (
    <SecretRow
      title={label}
      leading={logo(id)}
      inputId={inputId}
      fieldLabel={`${label} API key`}
      placeholder="New API key"
      replaceLabel={`Replace the ${label} key`}
      configured
      description={<span role="status">{said}</span>}
      busy={checking || removing}
      onSave={save}
      actions={
        <button ref={disconnect} type="button" className="settings-icon-btn danger" title={`Disconnect ${label}`} aria-label={`Disconnect ${label}`} disabled={checking} onClick={() => void ask()}>
          {checking ? <Loader2 size={14} className="icon-spin" /> : <Trash2 size={14} />}
        </button>
      }
      question={asking ? (
        <>
          <button type="button" className="settings-btn danger confirm" autoFocus disabled={removing} onClick={() => void remove()}>
            {removing && <Loader2 size={13} className="icon-spin" aria-hidden="true" />}
            Disconnect
          </button>
          <button type="button" className="settings-icon-btn" title="Cancel" aria-label="Cancel" disabled={removing} onClick={cancel}><X size={14} /></button>
        </>
      ) : undefined}
    />
  )
}
