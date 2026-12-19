import { useEffect, useState } from 'react'
import { useChatsStore } from '../../stores/chatsStore'
import { useLocalProjects } from '../../hooks/useLocalProjects'
import { ChatAvatar } from './ChatsSidebar'
import { GroupCreationDialog } from '../groups/GroupCreationDialog'
import { useGroupsStore } from '../../stores/groupsStore'
import { Modal } from '../ui/Modal'

export function NewChatDialog() {
  const kind = useChatsStore((s) => s.newChatKind)
  const session = useGroupsStore((s) => s.creation)
  const [initial] = useState(session)
  const close = () => useChatsStore.setState({ newChatOpen: false })
  const expired = kind === 'createGroup' && (!session || session !== initial)
  useEffect(() => {
    if (expired) close()
  }, [expired])
  if (kind !== 'createGroup') return <AgentChatDialog initialKind={kind} />
  return !expired && session ? <GroupCreationDialog session={session} close={close} /> : null
}

function AgentChatDialog({ initialKind }: { initialKind: 'direct' | 'group' }) {
  const snapshot = useChatsStore((s) => s.snapshot)
  const create = useChatsStore((s) => s.create)
  const loading = useChatsStore((s) => s.loading)
  const error = useChatsStore((s) => s.error)
  const projects = useLocalProjects()
  const [kind, setKind] = useState<'direct' | 'group'>(initialKind)
  const [selected, setSelected] = useState<string[]>([])
  const [name, setName] = useState('')
  const [projectId, setProjectId] = useState('')
  const close = () => { if (!loading) useChatsStore.setState({ newChatOpen: false }) }
  return <Modal open title="New chat" className="chat-dialog" onClose={close} closeDisabled={loading}>
      <form onSubmit={(event) => { event.preventDefault(); void create({ kind, agentIds: selected, ...(kind === 'group' ? { name: name.trim() } : {}), ...(kind === 'group' && projectId ? { projectId } : {}) }) }}>
        <div className="chat-kind-switch"><button type="button" aria-pressed={kind === 'direct'} onClick={() => { setKind('direct'); setSelected(selected.slice(0, 1)) }}>Agent DM</button><button type="button" aria-pressed={kind === 'group'} onClick={() => setKind('group')}>Group</button></div>
        {kind === 'group' && <label>Group name<input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} placeholder="billing-launch" /></label>}
        {kind === 'group' && <label>Project (optional)<select value={projectId} onChange={(event) => setProjectId(event.target.value)}><option value="">No project</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}
        <fieldset><legend>{kind === 'direct' ? 'Choose an agent' : 'Choose agents'}</legend>{snapshot.agents.map((agent) => <label key={agent.id} className="chat-agent-choice"><input type={kind === 'direct' ? 'radio' : 'checkbox'} name="agent" checked={selected.includes(agent.id)} disabled={!agent.available} onChange={(event) => setSelected(kind === 'direct' ? [agent.id] : event.target.checked ? [...selected, agent.id] : selected.filter((id) => id !== agent.id))} /><ChatAvatar name={agent.name} small /><span>{agent.name}<small>@{agent.slug} · {snapshot.devices.find((device) => device.id === agent.deviceId)?.name || 'This device'}</small></span></label>)}</fieldset>
        {!snapshot.agents.length && <p>Create and publish an agent in Automations first.</p>}
        {error && <p role="alert" className="chat-error">{error}</p>}
        <button className="chat-primary-button" type="submit" disabled={loading || selected.length < (kind === 'group' ? 2 : 1) || (kind === 'group' && !name.trim())}>{loading ? 'Creating…' : 'Create chat'}</button>
      </form>
  </Modal>
}
