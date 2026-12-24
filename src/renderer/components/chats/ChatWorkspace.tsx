import { useEffect, useState } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useChatsStore } from '../../stores/chatsStore'
import { GroupAgentsConsent, GroupCreationDialog } from '../groups/GroupCreationDialog'
import { PendingGroupWorkspace } from '../groups/PendingGroupWorkspace'
import { GroupWorkspace } from '../groups/GroupWorkspace'
import { useGroupCreations } from '../../stores/groupCreations'
import { useGroupsStore } from '../../stores/groupsStore'
import type { BotLook } from '../../../shared/bots/personal/look'
import { useBotsPolling, useBotsStore } from '../../stores/botsStore'
import { BotChatView } from '../bots/BotChatView'
import { BotDialogs } from '../bots/BotDialogs'
import { BotFace } from '../bots/face/BotFace'
import { Mascot } from './mascot/Mascot'
import '../../styles/chats.css'
import '../../styles/bots.css'

const FIRST_BOT_LOOK: BotLook = { colour: 'coral', accessory: 'headphones' }

export function ChatWorkspace() {
  const inGroup = useGroupsStore((s) => s.connected && !!s.target)
  const pendingGroup = useGroupCreations((s) => s.items.find((item) => item.request.opId === s.shown))
  const activeBotId = useChatsStore((s) => s.activeBotId)
  const bots = useBotsStore((s) => s.bots)
  const bot = activeBotId ? bots.find((entry) => entry.id === activeBotId) : undefined
  useBotsPolling()
  const newBot = () => useBotsStore.getState().openNewBot()
  if (inGroup) return <GroupWorkspace />
  if (pendingGroup) return <PendingGroupWorkspace item={pendingGroup} />
  if (bot) return <main className="chat-workspace" aria-label="Chats workspace"><BotChatView key={bot.id} bot={bot} /></main>
  return <main className="chat-workspace" aria-label="Chats workspace">
    <section className="chat-conversation">
      {/* Nothing to talk to yet: the first bot is one click away (bot-ui §4.1). */}
      {!bots.length ? <div className="chat-workspace-empty">
        <BotFace look={FIRST_BOT_LOOK} state="idle" size={96} view="full" className="bot-empty-face" />
        <h1>Make your first bot</h1>
        <p>Pick a colour and an accessory, and say what it should do. It asks for anything else it needs as it goes.</p>
        <button className="chat-primary-button" onClick={newBot}>New bot</button>
      </div> : <div className="chat-workspace-empty"><Mascot /><h1>Talk to your bots</h1>
        <span className="bot-empty-actions"><button className="chat-primary-button" onClick={newBot}>New bot</button></span></div>}
    </section>
  </main>
}

/** Create a new Group, for the creation offered when it opened: another one, or none, closes it. */
function GroupCreationHost() {
  const session = useGroupsStore((s) => s.creation)
  const [initial] = useState(session)
  const close = () => useChatsStore.setState({ newChatOpen: false })
  const expired = !session || session !== initial
  useEffect(() => {
    if (expired) close()
  }, [expired])
  return expired ? null : <GroupCreationDialog session={session} close={close} />
}

/**
 * Create a new Group and a bot's Rename, Change look and Delete. They open from the Chats sidebar too, which can show
 * beside a thread, so App keeps them whichever workspace shows (as `NewBotDialogHost` does for New bot).
 */
export function ChatDialogsHost() {
  const newChatOpen = useChatsStore((s) => s.newChatOpen)
  const groupId = useGroupsStore((s) => s.target?.groupId)
  const consent = useGroupCreations((s) => s.consents.find((waiting) => waiting.groupId === groupId))
  // Settings or a thread can cover the Group: the question waits until it is what the person sees.
  const inChats = useAppStore((s) => s.sidebarMode === 'chats')
  return <>{newChatOpen && <GroupCreationHost />}{consent && inChats && !newChatOpen && <GroupAgentsConsent key={consent.opId} consent={consent} />}<BotDialogs /></>
}
