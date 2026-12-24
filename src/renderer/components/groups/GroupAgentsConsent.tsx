import { addAgents, declineAgents, useGroupCreations, type AgentConsent } from '../../stores/groupCreations'
import { useGroupsStore } from '../../stores/groupsStore'
import { useSavedAgents } from './GroupCreationDialog'

/** Asks before the agents chosen for a new Group join it. Part of the Group's page: it can appear while someone types. */
export function GroupAgentsConsent({ groupId }: { groupId: string }) {
  const consent = useGroupCreations((s) => s.consents.find((waiting) => waiting.groupId === groupId))
  return consent ? <Question consent={consent} /> : null
}

function Question({ consent }: { consent: AgentConsent }) {
  const online = useGroupsStore((s) => s.online && !!s.creation?.port.addsAgents)
  const agents = useSavedAgents()
  const named = consent.agentIds.map((id) => agents.find((a) => a.id === id))
  return (
    <section className="group-consent" aria-label="Add agents to your Group?">
      <div role="status">
        <strong>Add {named.map((a) => a?.name ?? 'Unavailable agent').join(', ')}?</strong>
        <p>Everyone in this Group can ask these agents to work. Agents can read messages in #general.</p>
        {consent.error && <p role="alert">{consent.error}</p>}
      </div>
      <button className="settings-btn" disabled={consent.busy} onClick={() => declineAgents(consent)}>
        Not now
      </button>
      <button
        className="settings-btn"
        disabled={consent.busy || !online || !named.every((a) => a?.available)}
        onClick={() => void addAgents(consent)}
      >
        Add agents
      </button>
    </section>
  )
}
