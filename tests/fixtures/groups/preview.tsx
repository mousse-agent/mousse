import { createRoot } from 'react-dom/client'
import '../../../src/renderer/styles/global.css'
import '../../../src/renderer/styles/compact-shell.css'
import '../../../src/renderer/styles/polish.css'
import '../../../src/renderer/styles/modal-surface.css'
import '../../../src/renderer/styles/geist-fonts.css'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/settings.css'
import '../../../src/renderer/styles/specular.css'
import { ChatsSidebar } from '../../../src/renderer/components/chats/ChatsSidebar'
import { ChatWorkspace } from '../../../src/renderer/components/chats/ChatWorkspace'
import { useChatsStore } from '../../../src/renderer/stores/chatsStore'
import { useGroupsStore, type Panel } from '../../../src/renderer/stores/groupsStore'
import { atlas } from './atlas'

const params = new URLSearchParams(location.search)
const mode = params.get('view') ?? 'channel'
document.documentElement.dataset.theme = params.get('theme') ?? 'dark'
const api = atlas()
api.other.name = 'Studio'
api.online = () => mode !== 'offline'
Object.assign(window, {
  mousse: {
    platformRequest: {
      async request(method: string) {
        if (method === 'bots.personal.list') return { bots: [] }
        if (method === 'bots.remote.list') return { bots: [], computers: [] }
        if (method === 'bots.marks.list') return { marks: {} }
        throw new Error('Unavailable in this layout preview')
      }
    }
  }
})

const panels: Record<string, Panel> = {
  create: 'create',
  group: 'group',
  manage: 'manage',
  channel: 'channel',
  access: 'access',
  offline: 'channel'
}
useChatsStore.getState().activate('preview')
await useGroupsStore.getState().connect('preview', api)
await useChatsStore
  .getState()
  .openGroup('atlas', mode === 'general' ? 'general' : 'design', panels[mode] ?? null)
if (mode === 'collapsed') useGroupsStore.getState().toggle('atlas')

createRoot(document.getElementById('root')!).render(
  <div className="app" style={{ flexDirection: 'row', background: 'var(--surface-base)' }}>
    <div style={{ width: 264, overflow: 'auto', borderRight: '1px solid var(--ui-line)' }}>
      <ChatsSidebar />
    </div>
    <ChatWorkspace />
  </div>
)
